import unittest

from stats.summary import describe


class SummaryTest(unittest.TestCase):
    def test_describe(self):
        self.assertEqual(describe([1, 2, 3, 4]), {"count": 4, "mean": 2.5, "max": 4})
