"""Talks to the local Worker in apps/eval, started with `pnpm --filter @cf-chat/eval dev`."""

import asyncio
from pathlib import Path

import httpx

from .models import CaseInput, Chunk, Passages, Turn, Which

URL = "http://127.0.0.1:8799"


class Worker:
    def __init__(self, client: httpx.AsyncClient) -> None:
        self._client = client

    async def _post(self, path: str, body: dict, timeout: float = 120) -> dict:
        response = await self._client.post(path, json=body, timeout=timeout)
        if response.is_error:
            raise RuntimeError(f"{path} returned {response.status_code}: {response.text}")
        return response.json()

    async def index(self, document: Path) -> None:
        """Uploads one document and waits until it can be searched."""
        name = document.name
        indexed = await self._post("/documents", {"name": name, "content": document.read_text()})
        status = indexed["status"]
        while status != "completed":
            await asyncio.sleep(5)
            status = (await self._post("/documents/status", {"name": name}))["status"]

    async def search(self, case: str, inputs: CaseInput) -> Passages:
        found = await self._post("/search", {"messages": _messages(inputs)}, timeout=30)
        return Passages(case=case, **found)

    async def turn(self, model: Which, inputs: CaseInput, chunks: list[Chunk]) -> Turn:
        body = {
            "model": model,
            "messages": _messages(inputs),
            "chunks": [chunk.model_dump(by_alias=True) for chunk in chunks],
            "pageTitle": inputs.page_title,
        }
        return Turn.model_validate(await self._post("/turn", body))


def connect() -> httpx.AsyncClient:
    return httpx.AsyncClient(base_url=URL)


def _messages(inputs: CaseInput) -> list[dict]:
    return [message.model_dump() for message in inputs.messages]
