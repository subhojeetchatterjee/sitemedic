TAX_RATE = 0.1


def subtotal(items):
    """Sum of price * qty for every line."""
    return sum(item["price"] * item["qty"] for item in items)


def total(items, coupon=None):
    """Subtotal minus an optional percentage coupon, plus tax."""
    amount = subtotal(items)
    if coupon:
        amount -= coupon["percent"]
    return round(amount * (1 + TAX_RATE), 2)
