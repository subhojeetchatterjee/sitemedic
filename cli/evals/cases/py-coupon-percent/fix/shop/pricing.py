def apply_coupon(subtotal, coupon):
    if coupon is None:
        return subtotal
    if coupon["type"] == "percent":
        return round(subtotal * (1 - coupon["value"] / 100), 2)
    if coupon["type"] == "fixed":
        return round(max(subtotal - coupon["value"], 0), 2)
    raise ValueError(f"unknown coupon type {coupon['type']}")
