from pathlib import Path
import subprocess
import sys


def test_python_examples_validate():
    r = subprocess.run([sys.executable, "tools/validate_contracts.py"], cwd=str(Path(__file__).resolve().parents[1]))
    assert r.returncode == 0


def test_openapi_is_well_formed_yaml_with_unique_keys():
    """A merge once left contracts/v1/openapi.yaml with a route body spliced into another route and
    two `enum:` keys in one schema; the regex-based checks still passed. Parse it strictly."""
    import yaml

    class UniqueKeyLoader(yaml.SafeLoader):
        pass

    def construct_mapping(loader, node, deep=False):
        seen = set()
        for key_node, _ in node.value:
            key = loader.construct_object(key_node, deep=deep)
            assert key not in seen, f"duplicate key {key!r} at line {key_node.start_mark.line + 1}"
            seen.add(key)
        return loader.construct_mapping(node, deep)

    UniqueKeyLoader.add_constructor(yaml.resolver.BaseResolver.DEFAULT_MAPPING_TAG, construct_mapping)
    path = Path(__file__).resolve().parents[1] / "contracts" / "v1" / "openapi.yaml"
    spec = yaml.load(path.read_text(encoding="utf-8"), Loader=UniqueKeyLoader)
    for route, methods in spec["paths"].items():
        for method, operation in methods.items():
            if method in {"get", "post", "put", "patch", "delete"}:
                assert "responses" in operation, f"{method.upper()} {route} has no responses"
