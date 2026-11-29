# Showcase data (Desouk)

- Seed: `DATABASE_URL=... node server/scripts/seed-desouk.mjs` (idempotent). Creates 6 merchants and 20 offers around Desouk, Kafr El Sheikh. Rows are tagged `users.seed_tag = 'demo'`. These merchants cannot log in and their offers cannot be joined (409 `deal_unavailable`), even after the payment number is set.
- Tester accounts use `seed_tag = 'tester'` and are removed by the same wipe.
- Wipe: Admin > Settings > "حذف البيانات الأولية", or `DELETE /api/v1/admin/seed` with an admin token and body `{}`.
- SQL fallback: run `node -e` with `DealRepository.wipeSeed()`, or delete in this order for users with `seed_tag IS NOT NULL`: payments, product_reviews, loyalty_ledger, coupon_redemptions, notification_outbox, support_tickets, cart_items, push_devices, social_identities, phone_verifications, deal_memberships, deals, leader_profiles, products, supplier_profiles, users.
- Pickup points: OpenStreetMap landmarks inside Desouk (ODbL), listed as `DSK` in `server/web/index.html`. Not field-verified.
