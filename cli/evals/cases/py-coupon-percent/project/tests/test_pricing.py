import unittest

from shop.pricing import apply_coupon


class CouponTest(unittest.TestCase):
    def test_percent(self):
        self.assertEqual(apply_coupon(50.0, {"type": "percent", "value": 20}), 40.0)

    def test_fixed(self):
        self.assertEqual(apply_coupon(50.0, {"type": "fixed", "value": 5}), 45.0)
