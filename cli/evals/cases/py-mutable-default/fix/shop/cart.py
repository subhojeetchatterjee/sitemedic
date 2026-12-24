class Cart:
    def __init__(self, items=None):
        self.items = list(items) if items is not None else []

    def add(self, sku, qty=1):
        self.items.append((sku, qty))
        return self

    def count(self):
        return sum(qty for _, qty in self.items)
