import unittest

from billing.invoice import invoice_total


class InvoiceTest(unittest.TestCase):
    def test_total(self):
        self.assertEqual(invoice_total([("$1,000.00", 1), ("$2.25", 2)]), 1004.5)
