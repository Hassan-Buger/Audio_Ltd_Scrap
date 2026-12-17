"""Product repository with conservative deduplication and provenance tracking."""
from datetime import datetime, timezone
from typing import List, Optional, Tuple, Dict, Any
from decimal import Decimal
from sqlalchemy import select, update, func, or_, and_, desc, asc
from sqlalchemy.orm import Session, joinedload
from app.database.models.product import Product, ProductSpecification, PriceHistory
from app.database.models.category import Category, ProductCategory
from app.database.models.manufacturer import Manufacturer
from app.database.models.url import ProductSource
from app.schemas.product import ProductCreate, ProductUpdate


class ProductRepository:
    @staticmethod
    def _strip_numeric_suffix(slug: str) -> str:
        """Strip trailing -NNNN Magento ID suffix (preserving .html if present)."""
        import re
        if slug.lower().endswith(".html"):
            base = slug[:-5]
            base = re.sub(r"-\d{3,6}$", "", base)
            return f"{base}.html"
        return re.sub(r"-\d{3,6}$", "", slug)

    @staticmethod
    def find_existing_product(
        db: Session,
        canonical_url: str,
        sku: Optional[str] = None,
        ean: Optional[str] = None,
        brand_name: Optional[str] = None,
        target_product_id: Optional[int] = None
    ) -> Optional[Product]:
        """
        Conservative product identity resolution:
        0. Explicit target_product_id if supplied by queue/caller
        1. EAN/GTIN if present (strong global identifier)
        2. SKU + Brand if present (strong retailer/brand identifier)
        3. Canonical URL match (exact or trailing-slash normalized)
        4. Trailing URL slug match (normalizing category-path vs root-path and -NNNN suffix)
        """
        # 0. Explicit product ID match
        if target_product_id is not None:
            prod = db.get(Product, target_product_id)
            if prod:
                return prod

        # 1. EAN check
        if ean:
            prod = db.execute(select(Product).where(Product.ean == ean)).scalar_one_or_none()
            if prod:
                return prod

        # 2. SKU + Brand check
        if sku and brand_name:
            prod = db.execute(
                select(Product).where(
                    and_(Product.sku == sku, func.lower(Product.brand_name) == func.lower(brand_name))
                )
            ).scalar_one_or_none()
            if prod:
                return prod

        # 3. Canonical URL match (exact + trailing-slash normalized)
        if canonical_url:
            clean_url = canonical_url.rstrip("/")
            prod = db.execute(
                select(Product).where(
                    or_(Product.canonical_url == canonical_url, Product.canonical_url == clean_url, Product.canonical_url == f"{clean_url}/")
                )
            ).scalar_one_or_none()
            if prod:
                return prod

            # 4. Trailing URL slug match (handles category-prefixed vs root canonical Magento URLs & -NNNN suffixes)
            slug = clean_url.split("?")[0].split("/")[-1]
            if slug and ("." not in slug or slug.endswith(".html")):
                candidates = list(
                    db.execute(
                        select(Product).where(
                            or_(Product.canonical_url.ilike(f"%/{slug}"), Product.canonical_url.ilike(f"%/{slug}/"))
                        )
                    ).scalars().all()
                )
                if len(candidates) == 1:
                    return candidates[0]

                base_slug = ProductRepository._strip_numeric_suffix(slug)
                if base_slug and base_slug != slug:
                    suffix_candidates = list(
                        db.execute(
                            select(Product).where(
                                or_(
                                    Product.canonical_url.ilike(f"%/{base_slug}"),
                                    Product.canonical_url.ilike(f"%/{base_slug}/"),
                                    Product.canonical_url.ilike(f"%/{base_slug}-%"),
                                )
                            )
                        ).scalars().all()
                    )
                    if len(suffix_candidates) == 1:
                        return suffix_candidates[0]

        return None

    @staticmethod
    @staticmethod
    def _bound_str(value: Optional[str], max_len: int) -> Optional[str]:
        """Strip NUL bytes and enforce PostgreSQL String(N) column length."""
        if value is None:
            return None
        cleaned = value.replace("\x00", "").strip()
        if not cleaned:
            return None
        return cleaned[:max_len]

    @staticmethod
    def _bound_decimal(value: Optional[Decimal], max_abs: Decimal) -> Optional[Decimal]:
        """Ensure Decimal fits PostgreSQL Numeric(precision, scale) bounds."""
        if value is None:
            return None
        try:
            d = Decimal(value)
            if not d.is_finite() or abs(d) >= max_abs:
                return None
            return d
        except Exception:
            return None

    @staticmethod
    def upsert_product(
        db: Session,
        data: ProductCreate,
        target_product_id: Optional[int] = None,
        force_refresh: bool = False,
    ) -> Tuple[Product, bool]:
        """
        Create or update a product record, managing relationships, specs, price history, and provenance.
        Returns: (product, is_new)
        """
        now = datetime.now(timezone.utc)
        canon_url = ProductRepository._bound_str(data.canonical_url, 1024) or ""
        title = ProductRepository._bound_str(data.title, 512) or ""
        sku = ProductRepository._bound_str(data.sku, 100)
        ean = ProductRepository._bound_str(data.ean, 100)
        model = ProductRepository._bound_str(data.model, 100)
        brand_name = ProductRepository._bound_str(data.brand_name, 255)
        currency = ProductRepository._bound_str(data.currency, 3) or "EUR"
        availability = ProductRepository._bound_str(data.availability, 255)
        description = data.description.replace("\x00", "") if data.description else None
        price = ProductRepository._bound_decimal(data.price, Decimal("100000000"))
        regular_price = ProductRepository._bound_decimal(data.regular_price, Decimal("100000000"))

        existing = ProductRepository.find_existing_product(
            db,
            canonical_url=canon_url,
            sku=sku,
            ean=ean,
            brand_name=brand_name,
            target_product_id=target_product_id
        )

        is_new = False
        if existing:
            prod = existing
            if canon_url and prod.canonical_url != canon_url:
                collision = db.execute(
                    select(Product).where(
                        and_(Product.canonical_url == canon_url, Product.id != prod.id)
                    )
                ).scalar_one_or_none()
                if not collision:
                    prod.canonical_url = canon_url
            # Update mutable fields without overwriting non-null values with null
            if title and not prod.title:
                prod.title = title
            if prod.sku and prod.sku.upper() == "LT355529917":
                prod.sku = sku
            elif sku and not prod.sku:
                prod.sku = sku
            if ean and not prod.ean:
                prod.ean = ean
            if model and not prod.model:
                prod.model = model
            if brand_name and not prod.brand_name:
                prod.brand_name = brand_name
            if description:
                if force_refresh or not prod.description or len(description) > len(prod.description or ""):
                    prod.description = description
            if data.images:
                existing_imgs = prod.images or []
                existing_only_thumbs = bool(existing_imgs) and all(
                    any(t in str(u).lower() for t in ("/small_image/", "/thumbnail/", "/150x150/", "/65x65/"))
                    for u in existing_imgs
                )
                incoming_has_better = any(
                    not any(t in str(u).lower() for t in ("/small_image/", "/thumbnail/", "/150x150/", "/65x65/"))
                    for u in data.images
                )
                if not existing_imgs or len(data.images) > len(existing_imgs) or (existing_only_thumbs and incoming_has_better):
                    prod.images = data.images

            # Check price change for history
            if price is not None and prod.price != price:
                history = PriceHistory(
                    product_id=prod.id,
                    price=price,
                    regular_price=regular_price,
                    currency=currency,
                    observed_at=now
                )
                db.add(history)
                prod.price = price
                prod.regular_price = regular_price

            if availability is not None:
                prod.availability = availability
            if data.in_stock is not None:
                prod.in_stock = data.in_stock

            prod.is_complete = bool(
                prod.is_complete
                or data.is_complete
                or (prod.title and prod.price is not None and prod.description)
            )
            prod.updated_at = now
        else:
            is_new = True
            prod = Product(
                canonical_url=canon_url,
                title=title,
                sku=sku,
                ean=ean,
                model=model,
                manufacturer_id=data.manufacturer_id,
                brand_name=brand_name,
                price=price,
                regular_price=regular_price,
                currency=currency,
                availability=availability,
                in_stock=data.in_stock,
                description=description,
                images=data.images,
                is_complete=data.is_complete,
                created_at=now,
                updated_at=now
            )
            db.add(prod)
            db.flush()

            # Record initial price in history if price exists
            if price is not None:
                history = PriceHistory(
                    product_id=prod.id,
                    price=price,
                    regular_price=regular_price,
                    currency=currency,
                    observed_at=now
                )
                db.add(history)

        # Handle Brand/Manufacturer link if manufacturer_id not already set
        if not prod.manufacturer_id and prod.brand_name:
            man = db.execute(
                select(Manufacturer).where(func.lower(Manufacturer.name) == func.lower(prod.brand_name))
            ).scalar_one_or_none()
            if man:
                prod.manufacturer_id = man.id
                man.product_count_observed += 1

        # Add ProductSource provenance
        source_url = ProductRepository._bound_str(data.source_url or canon_url, 2048) or canon_url
        existing_src = db.execute(
            select(ProductSource).where(
                and_(ProductSource.product_id == prod.id, ProductSource.source_url == source_url)
            )
        ).scalar_one_or_none()
        if not existing_src:
            db.add(ProductSource(
                product_id=prod.id,
                source_url=source_url,
                discovery_type=data.discovery_type,
                crawl_job_id=data.crawl_job_id,
                discovered_at=now
            ))

        # Add category relationships
        for cat_id in data.category_ids:
            rel = db.execute(
                select(ProductCategory).where(
                    and_(ProductCategory.product_id == prod.id, ProductCategory.category_id == cat_id)
                )
            ).scalar_one_or_none()
            if not rel:
                db.add(ProductCategory(
                    product_id=prod.id,
                    category_id=cat_id,
                    crawl_job_id=data.crawl_job_id,
                    discovered_at=now
                ))
                cat = db.get(Category, cat_id)
                if cat:
                    cat.product_count_observed += 1

        # Add/update specifications (when force_refresh=True with incoming specs, replace stale specs)
        existing_specs = {s.label.lower(): s for s in prod.specifications}
        incoming_specs = []
        seen_spec_labels = set()
        for item in data.specifications:
            spec_label = ProductRepository._bound_str(item.label, 255)
            spec_value = item.value.replace("\x00", "") if item.value else ""
            if not spec_label or not spec_value:
                continue
            lbl_lower = spec_label.lower()
            if lbl_lower in seen_spec_labels:
                continue
            seen_spec_labels.add(lbl_lower)
            incoming_specs.append((lbl_lower, spec_label, spec_value, item))

        if force_refresh and incoming_specs:
            for lbl_lower, existing_spec in list(existing_specs.items()):
                if lbl_lower not in seen_spec_labels:
                    db.delete(existing_spec)
                    del existing_specs[lbl_lower]

        for lbl_lower, spec_label, spec_value, item in incoming_specs:
            bound_num = ProductRepository._bound_decimal(item.numeric_value, Decimal("100000000"))
            bound_unit = ProductRepository._bound_str(item.unit, 50)
            if lbl_lower in existing_specs:
                if force_refresh:
                    existing_spec = existing_specs[lbl_lower]
                    existing_spec.label = spec_label
                    existing_spec.value = spec_value
                    existing_spec.numeric_value = bound_num
                    existing_spec.unit = bound_unit
            else:
                spec = ProductSpecification(
                    product_id=prod.id,
                    label=spec_label,
                    value=spec_value,
                    numeric_value=bound_num,
                    unit=bound_unit
                )
                db.add(spec)
                existing_specs[lbl_lower] = spec

        db.flush()
        return prod, is_new

    @staticmethod
    def get_by_id(db: Session, product_id: int) -> Optional[Product]:
        stmt = (
            select(Product)
            .where(Product.id == product_id)
            .options(
                joinedload(Product.specifications),
                joinedload(Product.sources),
                joinedload(Product.translations),
                joinedload(Product.categories)
            )
        )
        return db.execute(stmt).unique().scalar_one_or_none()

    @staticmethod
    def get_by_sku(db: Session, sku: str) -> Optional[Product]:
        stmt = (
            select(Product)
            .where(Product.sku == sku)
            .options(
                joinedload(Product.specifications),
                joinedload(Product.sources),
                joinedload(Product.translations)
            )
        )
        return db.execute(stmt).unique().scalar_one_or_none()

    @staticmethod
    def get_by_ean(db: Session, ean: str) -> Optional[Product]:
        stmt = (
            select(Product)
            .where(Product.ean == ean)
            .options(
                joinedload(Product.specifications),
                joinedload(Product.sources),
                joinedload(Product.translations)
            )
        )
        return db.execute(stmt).unique().scalar_one_or_none()

    @staticmethod
    def list_products(
        db: Session,
        page: int = 1,
        page_size: int = 50,
        search: Optional[str] = None,
        sku: Optional[str] = None,
        ean: Optional[str] = None,
        brand: Optional[str] = None,
        category: Optional[str] = None,
        category_id: Optional[int] = None,
        manufacturer_id: Optional[int] = None,
        min_price: Optional[Decimal] = None,
        max_price: Optional[Decimal] = None,
        sort_by: str = "id",
        sort_order: str = "asc"
    ) -> Tuple[List[Product], int]:
        """Query products with filtering, search, and pagination."""
        stmt = select(Product).options(
            joinedload(Product.specifications),
            joinedload(Product.categories),
            joinedload(Product.translations),
        )
        count_stmt = select(func.count(func.distinct(Product.id)))

        if category:
            clean_cat = category.strip()
            cat_kw = f"%{clean_cat.replace('-', '%')}%"
            cat_filter = or_(
                Category.slug == clean_cat,
                Category.slug.ilike(f"%{clean_cat}%"),
                Category.name.ilike(f"%{clean_cat}%"),
                Category.name.ilike(cat_kw),
                Product.brand_name.ilike(f"%{clean_cat}%"),
                Product.brand_name.ilike(cat_kw)
            )
            stmt = stmt.outerjoin(ProductCategory, ProductCategory.product_id == Product.id).outerjoin(
                Category, Category.id == ProductCategory.category_id
            ).where(cat_filter)
            count_stmt = count_stmt.outerjoin(ProductCategory, ProductCategory.product_id == Product.id).outerjoin(
                Category, Category.id == ProductCategory.category_id
            ).where(cat_filter)
        elif category_id is not None:
            stmt = stmt.join(ProductCategory, ProductCategory.product_id == Product.id).where(
                ProductCategory.category_id == category_id
            )
            count_stmt = count_stmt.join(ProductCategory, ProductCategory.product_id == Product.id).where(
                ProductCategory.category_id == category_id
            )

        conditions = []
        if search:
            kw = f"%{search}%"
            conditions.append(
                or_(
                    Product.title.ilike(kw),
                    Product.sku.ilike(kw),
                    Product.ean.ilike(kw),
                    Product.brand_name.ilike(kw),
                    Product.description.ilike(kw)
                )
            )
        if sku:
            conditions.append(Product.sku == sku)
        if ean:
            conditions.append(Product.ean == ean)
        if brand:
            conditions.append(Product.brand_name.ilike(f"%{brand}%"))
        if manufacturer_id is not None:
            conditions.append(Product.manufacturer_id == manufacturer_id)
        if min_price is not None:
            conditions.append(Product.price >= min_price)
        if max_price is not None:
            conditions.append(Product.price <= max_price)

        if conditions:
            stmt = stmt.where(and_(*conditions))
            count_stmt = count_stmt.where(and_(*conditions))

        total = db.scalar(count_stmt) or 0

        # Sort
        sort_col = getattr(Product, sort_by, Product.id)
        order_fn = desc if sort_order.lower() == "desc" else asc
        stmt = stmt.order_by(order_fn(sort_col))

        offset = (page - 1) * page_size
        stmt = stmt.offset(offset).limit(page_size)
        items = list(db.execute(stmt).scalars().unique().all())

        return items, total

    @staticmethod
    def update_product(db: Session, product_id: int, updates: ProductUpdate) -> Optional[Product]:
        prod = db.get(Product, product_id)
        if not prod:
            return None

        update_dict = updates.model_dump(exclude_unset=True)
        for k, v in update_dict.items():
            setattr(prod, k, v)

        prod.updated_at = datetime.now(timezone.utc)
        db.flush()
        return prod

    @staticmethod
    def delete_product(db: Session, product_id: int) -> bool:
        prod = db.get(Product, product_id)
        if not prod:
            return False
        db.delete(prod)
        db.flush()
        return True
