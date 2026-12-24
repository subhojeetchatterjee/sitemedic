from cart.pricing import total


def test_total_without_coupon():
    assert total([{"price": 10, "qty": 2}]) == 22.0


def test_total_with_percentage_coupon():
    # 20% off a 50.00 subtotal, then 10% tax
    assert total([{"price": 25, "qty": 2}], coupon={"percent": 20}) == 44.0
