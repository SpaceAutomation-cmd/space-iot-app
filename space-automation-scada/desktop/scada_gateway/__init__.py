"""SpaceIoT Space Automation SCADA local Modbus TCP PLC gateway (Phase 1C).

Polls PLCs read-only over Modbus TCP (FC 01/02/03/04 only) and pushes raw readings to the SCADA
Engine (POST /api/v1/scada/projects/{id}/ingest). It never writes to a PLC.
"""
__version__ = "0.1.0"
