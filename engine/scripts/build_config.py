"""Write Make's effective native configuration only when its contents change."""
import hashlib
import json
import os
from pathlib import Path
import shlex
import shutil
import subprocess
import sys
import tempfile


def digest(path):
    return hashlib.sha256(Path(path).read_bytes()).hexdigest()


def store(path, value):
    path = Path(path)
    data = json.dumps(value, sort_keys=True, indent=2) + "\n"
    if path.exists() and path.read_text() == data:
        return
    path.parent.mkdir(parents=True, exist_ok=True)
    with tempfile.NamedTemporaryFile(mode="w", dir=path.parent, delete=False) as file:
        file.write(data)
    os.replace(file.name, path)


def configuration(variables):
    config = {key: os.environ[key] for key in variables}
    if "CXX" in config:
        compiler = shlex.split(config["CXX"])
        config.update(executable=shutil.which(compiler[0]),
                      compiler_sha256=digest(shutil.which(compiler[0])),
                      version=subprocess.check_output(compiler + ["--version"], text=True).strip(),
                      target=subprocess.check_output(compiler + ["-dumpmachine"], text=True).strip())
    return config


if sys.argv[1] == "manifest":
    exe = Path(sys.argv[2])
    # -MMD records the actual translation-unit inputs, including alternate headers.
    inputs = {Path("Makefile")}
    for source in sys.argv[3:]:
        depfile = Path("build") / Path(source).with_suffix(".d")
        rule = depfile.read_text().replace("\\\n", " ").splitlines()[0]
        inputs.update(map(Path, shlex.split(rule.split(":", 1)[1])))
    inputs = sorted(inputs)
    store(str(exe) + ".manifest", {
        "source_tree_sha256": hashlib.sha256("".join(
            f"{p} {digest(p)}\n" for p in inputs).encode()).hexdigest(),
        "generated_headers": {str(p): digest(p) for p in inputs if "generated" in p.name},
        "compile": json.loads(Path("build/compile.json").read_text()),
        "link": json.loads(Path("build/link.json").read_text()),
        "executable_sha256": digest(exe),
    })
elif sys.argv[1] == "variant":
    exe, header = map(Path, sys.argv[2:4])
    store(str(exe) + ".manifest", {
        "build": configuration(["CXX", "CPPFLAGS", "CXXFLAGS", "LDFLAGS", "LDLIBS", "SRCS"]),
        "selected_header": str(header),
        "selected_header_sha256": digest(header),
        "executable_sha256": digest(exe),
    })
else:
    store(sys.argv[1], configuration(sys.argv[2:]))
