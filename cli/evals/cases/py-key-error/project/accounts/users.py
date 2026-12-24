import json


def normalize(record):
    return {
        "name": record["name"].strip().title(),
        "email": record["e-mail"].strip().lower(),
    }


def load_users(path):
    with open(path, encoding="utf-8") as f:
        return [normalize(r) for r in json.load(f)]
