"""Started by the console: python3 -I run.py <verb> [argument ...], with the request on stdin."""
import sys
from pathlib import Path

sys.dont_write_bytecode = True
sys.path.insert(0, str(Path(__file__).resolve().parent))

from oci_docker.cli import main  # noqa: E402

sys.exit(main(sys.argv[1:]))
