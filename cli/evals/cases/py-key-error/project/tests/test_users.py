import os
import unittest

from accounts.users import load_users

DATA = os.path.join(os.path.dirname(__file__), "..", "data", "users.json")


class UsersTest(unittest.TestCase):
    def test_load_users(self):
        users = load_users(DATA)
        self.assertEqual(users[0], {"name": "Ada Lovelace", "email": "ada@example.com"})
        self.assertEqual(len(users), 2)
