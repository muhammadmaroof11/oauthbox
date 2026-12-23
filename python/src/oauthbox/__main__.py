"""`python -m oauthbox [--port 4000] [--host 127.0.0.1] [--seed google-mock.yaml]`: run the server in the foreground.
`python -m oauthbox agents`: print the instructions for AI agents writing tests."""
import os
import subprocess
import sys

from . import _server_command


def main() -> None:
    if sys.argv[1:2] == ["agents"]:
        # The instructions for AI agents writing tests with oauthbox.
        from pathlib import Path

        print((Path(__file__).parent / "_server" / "AGENTS.md").read_text(encoding="utf-8"))
        return
    cmd = _server_command() + sys.argv[1:]
    if os.name == "nt":
        sys.exit(subprocess.call(cmd))
    os.execv(cmd[0], cmd)


if __name__ == "__main__":
    main()
