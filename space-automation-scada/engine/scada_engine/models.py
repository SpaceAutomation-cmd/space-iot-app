"""Shared project format v1 (Desktop PySide6 + Web Next.js) and API models.

A project file is JSON:
  {"format": "space-automation-scada.project", "schemaVersion": 1,
   "project": {...}, "tagBindings": [...], "screens": [...]}

Tag sources point at data SpaceIoT Core already owns: a 4G controller channel
(networkdevices.controller.controllerId + DI1..AO2) or a Ground Monitoring site field
(groundsites.siteTopic). The engine never talks to devices: values come from Core.
Phase 0 has no control widgets: remote output commands stay in Core's command API.
"""
from __future__ import annotations

from datetime import datetime
from typing import Annotated, Any, Literal, Union

from pydantic import BaseModel, ConfigDict, Field, field_validator, model_validator

PROJECT_FORMAT = "space-automation-scada.project"
SCHEMA_VERSION = 1

TAG_PATTERN = r"^[A-Za-z][A-Za-z0-9_.-]{0,63}$"
KEY_PATTERN = r"^[a-z0-9][a-z0-9_-]{0,63}$"
# Same channel naming and limits as Core (controllerProtocol IO_LIMITS: DI/DO 16, AI 8, AO 2).
CHANNEL_PATTERN = r"^(DI([1-9]|1[0-6])|DO([1-9]|1[0-6])|AI[1-8]|AO[12])$"
CONTROLLER_ID_PATTERN = r"^[A-Za-z0-9_-]{1,64}$"
# Field names as SpaceIoT Core stores them in groundtelemetries (backend/src/models/GroundTelemetry.ts).
GROUND_FIELDS = ("waterLevelBglM", "depthM", "temperatureC", "levelVoltageV", "temperatureVoltageV",
                 "levelStatus", "temperatureStatus", "signalCsq")


class _Strict(BaseModel):
    model_config = ConfigDict(extra="forbid", str_strip_whitespace=True)


class ControllerChannelSource(_Strict):
    kind: Literal["controller"]
    controllerId: str = Field(pattern=CONTROLLER_ID_PATTERN)
    channel: str = Field(pattern=CHANNEL_PATTERN)


class GroundSiteSource(_Strict):
    kind: Literal["ground"]
    siteTopic: str = Field(min_length=1, max_length=160, pattern=r"^[A-Za-z0-9_./-]+$")
    field: Literal[GROUND_FIELDS]  # type: ignore[valid-type]


TagSource = Annotated[Union[ControllerChannelSource, GroundSiteSource], Field(discriminator="kind")]


class TagBinding(_Strict):
    tag: str = Field(pattern=TAG_PATTERN)
    description: str | None = Field(default=None, max_length=200)
    source: TagSource
    unit: str | None = Field(default=None, max_length=16)
    decimals: int | None = Field(default=None, ge=0, le=4)


WidgetType = Literal["label", "value", "indicator", "gauge", "trend", "pipe", "tank", "image"]
DATA_WIDGETS = {"value", "indicator", "gauge", "trend", "tank"}


class Widget(_Strict):
    id: str = Field(pattern=KEY_PATTERN)
    type: WidgetType
    x: int = Field(ge=0, le=20000)
    y: int = Field(ge=0, le=20000)
    w: int = Field(ge=1, le=20000)
    h: int = Field(ge=1, le=20000)
    tag: str | None = Field(default=None, pattern=TAG_PATTERN)
    props: dict[str, str | int | float | bool | None] = Field(default_factory=dict, max_length=50)

    @model_validator(mode="after")
    def _data_widgets_need_a_tag(self) -> "Widget":
        if self.type in DATA_WIDGETS and not self.tag:
            raise ValueError(f"widget {self.id}: a {self.type} widget needs a tag")
        return self


class Screen(_Strict):
    key: str = Field(pattern=KEY_PATTERN)
    title: str = Field(min_length=1, max_length=120)
    order: int = Field(default=0, ge=0, le=10000)
    width: int = Field(default=1920, ge=320, le=20000)
    height: int = Field(default=1080, ge=240, le=20000)
    widgets: list[Widget] = Field(default_factory=list, max_length=2000)

    @field_validator("widgets")
    @classmethod
    def _unique_widget_ids(cls, v: list[Widget]) -> list[Widget]:
        ids = [w.id for w in v]
        dup = {i for i in ids if ids.count(i) > 1}
        if dup:
            raise ValueError(f"duplicate widget ids: {sorted(dup)}")
        return v


class ProjectMeta(_Strict):
    name: str = Field(min_length=1, max_length=120)
    description: str | None = Field(default=None, max_length=2000)


class ProjectFile(_Strict):
    format: Literal["space-automation-scada.project"] = PROJECT_FORMAT
    schemaVersion: Literal[1] = SCHEMA_VERSION
    project: ProjectMeta
    tagBindings: list[TagBinding] = Field(default_factory=list, max_length=5000)
    screens: list[Screen] = Field(default_factory=list, max_length=500)

    @model_validator(mode="after")
    def _references(self) -> "ProjectFile":
        tags = [b.tag for b in self.tagBindings]
        dup = {t for t in tags if tags.count(t) > 1}
        if dup:
            raise ValueError(f"duplicate tags: {sorted(dup)}")
        keys = [s.key for s in self.screens]
        dupk = {k for k in keys if keys.count(k) > 1}
        if dupk:
            raise ValueError(f"duplicate screen keys: {sorted(dupk)}")
        known = set(tags)
        for s in self.screens:
            for w in s.widgets:
                if w.tag and w.tag not in known:
                    raise ValueError(f"screen {s.key} widget {w.id}: unknown tag {w.tag}")
        return self


# ─── API models ───────────────────────────────────────────────────────────────

class ProjectCreate(_Strict):
    name: str = Field(min_length=1, max_length=120)
    description: str | None = Field(default=None, max_length=2000)


class ProjectOut(BaseModel):
    id: str
    name: str
    description: str | None = None
    schemaVersion: int
    createdAt: datetime
    updatedAt: datetime
    # Batch 2 (P1-7): the caller's project role (owner | engineer | operator | viewer) and whether the
    # project is shared with them (someone else owns it).
    role: Literal["owner", "engineer", "operator", "viewer"] = "owner"
    shared: bool = False
    memberCount: int = 0
    # Phase 3A: the template a project was built from (metadata.template), e.g. "vidc-pump-house-v1".
    template: str | None = None


class ValidationReport(BaseModel):
    valid: bool
    tagCount: int = 0
    screenCount: int = 0
    widgetCount: int = 0
    errors: list[dict[str, Any]] = Field(default_factory=list)
