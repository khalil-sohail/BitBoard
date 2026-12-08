"""Run real parallel compiler/linker invocations on a disposable two-TU project."""
from pathlib import Path
import json
import shutil
import subprocess
import tempfile

ENGINE = Path(__file__).resolve().parents[1]


def verify(root):
    for name in ("scripts", "src", "include/tuning"):
        (root / name).mkdir(parents=True)
    shutil.copy(ENGINE / "Makefile", root)
    shutil.copy(ENGINE / "scripts/build_config.py", root / "scripts")
    (root / "src/main.cpp").write_text('#include "direct.hpp"\nint main(){return VALUE;}\n')
    (root / "src/other.cpp").write_text('int other(){return 0;}\n')
    (root / "include/direct.hpp").write_text('#include "indirect.hpp"\n')
    (root / "include/indirect.hpp").write_text('#include "tuning/generated_values.hpp"\n')
    generated = root / "include/tuning/generated_values.hpp"
    generated.write_text('#define VALUE 0\n')
    flags = {}

    def build(label, objects, link=True):
        command = ["make", "-j2", "all", *[f"{k}={v}" for k, v in flags.items()]]
        output = subprocess.check_output(command, cwd=root, text=True)
        compiled = [line.split(" -c ")[1].split()[0] for line in output.splitlines()
                    if " -c " in line]
        assert set(compiled) == set(objects), (label, output)
        assert (" -o chess-engine\n" in output) == link, (label, output)
        print(label, compiled, "linked" if link else "no link")
        return json.loads((root / "chess-engine.manifest").read_text())

    both = ["src/main.cpp", "src/other.cpp"]
    initial = build("clean", both)
    assert initial == build("no-op", [], False)
    for path in ["src/main.cpp", "include/direct.hpp", "include/indirect.hpp"]:
        with (root / path).open("a") as file:
            file.write("\n")
        build(path, both[:1])
    generated.write_text('#define VALUE 7\n')
    updated = build("generated", both[:1])
    assert updated["source_tree_sha256"] != initial["source_tree_sha256"]
    assert subprocess.run([root / "chess-engine"]).returncode == 7
    (root / "build/src/main.d").unlink()
    build("missing dependency file", both[:1])
    wrapper = root / "test-cxx"
    wrapper.write_text('#!/bin/sh\nexec g++ "$@"\n')
    wrapper.chmod(0o755)
    flags["CXX"] = str(wrapper)
    old = build("compiler", both)
    with wrapper.open("a") as file:
        file.write("# toolchain update\n")
    assert build("compiler replaced", both)["compile"] != old["compile"]
    for name, value in [("CPPFLAGS", "-DFIXTURE"), ("OPT_FLAGS", "-O0 -g"),
                        ("ARCH_FLAGS", ""), ("RELEASE_FLAGS", ""),
                        ("CXXFLAGS", "-Iinclude -O2")]:
        flags[name] = value
        build(name, both)
    for name, value in [("LDFLAGS", "-Wl,--as-needed"), ("LDLIBS", "-lm")]:
        flags[name] = value
        build(name, [])
    flags.clear()
    restored = build("restore optimized", both)
    assert restored == updated
    with (root / "Makefile").open("a") as file:
        file.write("\n# recipe revision\n")
    build("recipe", both)
    subprocess.run(["make", "fclean"], cwd=root, check=True)
    assert build("clean rebuild", both)["executable_sha256"] == updated["executable_sha256"]


with tempfile.TemporaryDirectory() as directory:
    verify(Path(directory))
