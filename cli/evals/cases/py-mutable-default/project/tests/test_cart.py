import unittest

from shop.cart import Cart


class CartTest(unittest.TestCase):
    def test_carts_are_independent(self):
        first = Cart().add("apple", 2)
        second = Cart()
        self.assertEqual(first.count(), 2)
        self.assertEqual(second.count(), 0)
