"""Adapters to SpaceIoT Core (Task 6). Core stays the single source of truth for the device
registry, authentication and MQTT command delivery; the engine only calls Core's existing APIs and
(Phase 1) consumes Core-produced internal events.

Location note: the Phase 0 brief names engine/app/integrations/; the engine's package is
scada_engine, so these live in engine/scada_engine/integrations/.
"""
