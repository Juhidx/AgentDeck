import asyncio
import json
import sys
from pathlib import Path
from urllib.parse import urlsplit

from google.antigravity import Agent, CapabilitiesConfig, GeminiAPIEndpoint, LocalAgentConfig, ModelTarget


async def main() -> None:
    fixture = json.load(sys.stdin)
    endpoint = urlsplit(fixture["endpoint"])
    if endpoint.scheme != "http" or endpoint.hostname != "127.0.0.1" or not endpoint.port:
        raise ValueError("The fixture endpoint must use loopback.")
    workspace = Path(fixture["workspace"]).resolve(strict=True)

    def read_workspace_text(path: str) -> dict[str, str]:
        """Read a small text file using its absolute path in the assigned workspace."""
        try:
            requested = Path(path)
            if not requested.is_absolute() or not requested.is_relative_to(workspace):
                return {"error": "Outside the assigned workspace."}
            resolved = requested.resolve(strict=True)
            if not resolved.is_relative_to(workspace) or not resolved.is_file():
                return {"error": "Outside the assigned workspace."}
            with resolved.open("rb") as file:
                contents = file.read(4097)
            if len(contents) > 4096:
                return {"error": "The fixture file is too large."}
            return {"text": contents.decode("utf-8")}
        except (OSError, ValueError):
            return {"error": "The fixture file could not be read."}

    config = LocalAgentConfig(
        app_data_dir=fixture["dataDirectory"],
        workspaces=[str(workspace)],
        model=ModelTarget(name="gemini-4-hydrogen", endpoint=GeminiAPIEndpoint(base_url=fixture["endpoint"])),
        capabilities=CapabilitiesConfig(enabled_tools=[]),
        enable_subagents=False,
        tools=[read_workspace_text],
    )
    async with Agent(config) as agent:
        response = await agent.chat("Run the loopback file scope fixture.")
        print(await response.text())


if __name__ == "__main__":
    asyncio.run(main())
