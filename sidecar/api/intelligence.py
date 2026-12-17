"""Read-only hardware, registry, and planning routes.

Recording a benchmark stores a number the caller already measured.
These routes do not launch Wan, XTTS, or Ampixa.
"""
from __future__ import annotations

from typing import Any

from fastapi import APIRouter, HTTPException
from pydantic import BaseModel, Field

from intelligence.benchmarks import add_record, compare, load
from intelligence.hardware import runtime_snapshot, static_profile
from intelligence.pipeline import plan_pipeline
from intelligence.registry import evaluate, tasks_payload
from intelligence.selection import select_model

router = APIRouter()


class SelectRequest(BaseModel):
    task: str
    mode: str = "best"
    override_id: str | None = None


class PlanRequest(BaseModel):
    pipeline: str
    speech_sec: float | None = None


class BenchmarkRequest(BaseModel):
    kind: str
    model_id: str
    backend: str | None = None
    quantization: str | None = None
    resolution: str | None = None
    settings: dict[str, Any] = Field(default_factory=dict)
    hardware_id: str | None = None
    seconds_per_output_second: float | None = None
    peak_bytes: int | None = None
    success: bool = False
    metric: str | None = None
    score: float | None = None
    human: bool = False
    source: str = "manual"


def _rows() -> list[dict[str, Any]]:
    profile = static_profile()
    runtime = runtime_snapshot()
    return evaluate(profile, runtime)


@router.get("/intelligence/hardware")
def get_hardware_profile():
    return static_profile()


@router.get("/intelligence/runtime")
def get_runtime():
    return runtime_snapshot()


@router.get("/intelligence/registry")
def get_registry():
    return tasks_payload(_rows())


@router.post("/intelligence/select")
def post_select(request: SelectRequest):
    return select_model(
        request.task,
        _rows(),
        mode=request.mode,
        records=load(),
        override_id=request.override_id,
    )


@router.post("/intelligence/plan")
def post_plan(request: PlanRequest):
    try:
        return plan_pipeline(request.pipeline, speech_sec=request.speech_sec)
    except ValueError as exc:
        raise HTTPException(status_code=400, detail=str(exc)) from exc


@router.get("/intelligence/compare")
def get_compare():
    return {"rows": compare(_rows(), load())}


@router.post("/intelligence/benchmarks")
def post_benchmark(request: BenchmarkRequest):
    try:
        stored = add_record(request.model_dump())
    except ValueError as exc:
        raise HTTPException(status_code=400, detail=str(exc)) from exc
    return stored
