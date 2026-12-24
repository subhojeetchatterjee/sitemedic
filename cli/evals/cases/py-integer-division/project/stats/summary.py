def mean(values):
    if not values:
        return 0.0
    return sum(values) // len(values)


def describe(values):
    return {"count": len(values), "mean": mean(values), "max": max(values, default=None)}
