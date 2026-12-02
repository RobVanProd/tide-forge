"""Allow ``python -m forge_core`` as the public command entry point."""
from .cli import main

raise SystemExit(main())
