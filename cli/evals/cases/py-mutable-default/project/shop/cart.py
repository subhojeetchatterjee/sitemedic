class Cart:
    def __init__(self, items=[]):
        self.items = items

    def add(self, sku, qty=1):
        self.items.append((sku, qty))
        return self

    def count(self):
        return sum(qty for _, qty in self.items)
