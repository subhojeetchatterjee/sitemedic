def apply_coupon(subtotal, coupon):
    if coupon is None:
        return subtotal
    if coupon["type"] == "percent":
        return round(subtotal - coupon["value"], 2)
    if coupon["type"] == "fixed":
        return round(max(subtotal - coupon["value"], 0), 2)
    raise ValueError(f"unknown coupon type {coupon['type']}")
