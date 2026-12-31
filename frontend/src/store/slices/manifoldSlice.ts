import { createSlice, createAsyncThunk, PayloadAction } from '@reduxjs/toolkit';
import { API_ENDPOINTS } from '@/lib/config';
import { apiFetch } from '@/lib/apiFetch';
import { serverReason } from '@/lib/valveStatus';

// Interfaces
interface Alarm {
  alarmId: string;
  severity: 'INFO' | 'WARNING' | 'CRITICAL';
  message: string;
  timestamp: string;
  acknowledged: boolean;
  acknowledgedBy?: string;
  acknowledgedAt?: string;
  resolved?: boolean;
  resolvedAt?: string;
  alarmType?: 'COMM_LOSS' | 'LOW_PRESSURE' | 'HIGH_PRESSURE' | 'VALVE_FAULT' |
              'IO_FAULT' | 'DEVICE_OFFLINE' | 'BATTERY_LOW' | 'SENSOR_FAULT' |
              'THRESHOLD_BREACH' | 'TAMPER' | 'MANUAL';
}

interface Schedule {
  scheduleId: string;
  enabled: boolean;
  cronExpression: string;
  action: 'ON' | 'OFF';
  duration: number;
  startAt?: string;
  endAt?: string;
  createdBy: string;
  createdAt: string;
}

/** `commandStatus` socket payload (backend services/valveCommands.ts commandStatusEvent). */
export interface CommandStatusEvent {
  commandId: string;
  manifoldId: string;
  valveId?: string;
  valveNumber?: number;
  action?: 'ON' | 'OFF';
  status: 'FAILED' | 'EXPIRED' | string;
  message?: string;
  timestamp?: string;
}

interface Valve {
  _id: string;
  valveId: string;
  manifoldId: string;
  valveNumber: number;
  esp32PinNumber: number;
  specifications: {
    type: string;
    size: string;
    voltage: string;
    manufacturer: string;
    model: string;
    serialNumber: string;
  };
  operationalData: {
    /** Last state the controller reported. Only device reports change it. */
    currentStatus: 'ON' | 'OFF' | 'FAULT';
    /** State the last sent command asked for, until the controller reports it. */
    requestedStatus?: 'ON' | 'OFF';
    requestedAt?: string;
    reportedStatus?: 'ON' | 'OFF' | 'FAULT';
    reportedAt?: string;
    autoOffAt?: string;
    /** Start of the ON period, and an OFF the board has not confirmed (lib/valveStatus.ts valveDisplay). */
    onSince?: string;
    offPendingSince?: string;
    offAlarmAt?: string;
    /** "Checked on site, valve is closed". */
    siteCheckedAt?: string;
    mode: 'AUTO' | 'MANUAL';
    lastCommand?: {
      action: 'ON' | 'OFF' | 'PULSE';
      timestamp: string;
      issuedBy: string;
    };
    cycleCount: number;
    totalRuntime: number;
    autoOffDurationSec: number;
  };
  position: {
    flowOrder: number;
    zone: string;
  };
  alarms: Alarm[];
  alarmConfig?: {
    enabled: boolean;
    ruleType: 'THRESHOLD' | 'STATUS';
    metric: 'pressure' | 'flow' | 'runtime' | 'status';
    operator: '>' | '<' | '>=' | '<=' | '==' | '!=';
    threshold?: number;
    triggerStatus?: 'FAULT' | 'OFF';
    severity?: 'INFO' | 'WARNING' | 'CRITICAL';
    notify: boolean;
  };
  schedules: Schedule[];
  createdAt: string;
  updatedAt: string;
}

interface Component {
  _id: string;
  componentId: string;
  manifoldId: string;
  componentType: string;
  specifications: {
    manufacturer: string;
    model: string;
    serialNumber: string;
    size: string;
    material: string;
    rating: string;
    hasDCLatch: boolean;
  };
  position: {
    flowOrder: number;
    section: 'INLET' | 'FILTER' | 'CONTROL' | 'VALVE_BANK' | 'OUTLET';
    description: string;
  };
  maintenance: {
    lastServiceDate?: string;
    nextServiceDate?: string;
    serviceInterval: number;
    history: Array<{
      date: string;
      technician: string;
      workPerformed: string;
      partsReplaced: string[];
      cost: number;
      notes: string;
    }>;
  };
}

interface Manifold {
  _id: string;
  manifoldId: string;
  name: string;
  esp32DeviceId: string | {
    _id: string;
    name: string;
    status: 'online' | 'offline';
    mqttTopic: string;
    lastSeen: string;
  };
  owner: string;
  specifications: {
    inletSize: string;
    outletSize: string;
    valveCount: number;
    maxPressure: number;
    maxFlowRate: number;
    manufacturer: string;
    model: string;
  };
  installationDetails: {
    location: string;
    coordinates: {
      latitude: number;
      longitude: number;
    };
    installationDate: string;
    installedBy: string;
    notes: string;
  };
  status: 'Active' | 'Maintenance' | 'Offline' | 'Fault';
  metadata: {
    totalCycles: number;
    lastMaintenanceDate?: string;
    nextMaintenanceDate?: string;
    tags: string[];
  };
  createdAt: string;
  updatedAt: string;
}

// LoRaWAN device uplink sensor data
export interface DeviceSensorData {
  deviceId: string;       // matches manifold's esp32DeviceId (_id or string)
  receivedAt: string;     // ISO timestamp of uplink arrival
  pt1: number | null;     // Pressure Transducer 1 reading (ESP32 `pressure` arrives here as pt1)
  pt2: number | null;     // Pressure Transducer 2 reading
  battery: number | null; // Battery % or voltage (0–100 or V)
  solar: number | null;   // Solar input reading
  tamper: boolean;        // Tamper switch state
  rssi?: number | null;   // LoRa RSSI (dBm)
  snr?: number | null;    // LoRa SNR (dB)
}

interface ManifoldState {
  manifolds: Manifold[];
  selectedManifold: Manifold | null;
  valves: { [manifoldId: string]: Valve[] };
  components: { [manifoldId: string]: Component[] };
  sensorData: { [deviceId: string]: DeviceSensorData };
  /** Last `commandAcknowledged` socket event (manifold-{code} room). */
  lastCommandAck: { commandId: string; manifoldId: string; at: string } | null;
  /** Last `commandStatus` socket event: a command that FAILED or EXPIRED. */
  lastCommandStatus: CommandStatusEvent | null;
  loading: boolean;
  error: string | null;
}

/** Nothing is waiting for the board any more (OFF confirmed, or checked on site). */
function clearPending(valve: Valve) {
  Object.assign(valve.operationalData, { onSince: undefined, autoOffAt: undefined, offPendingSince: undefined, offAlarmAt: undefined });
}

const initialState: ManifoldState = {
  manifolds: [],
  selectedManifold: null,
  valves: {},
  components: {},
  sensorData: {},
  lastCommandAck: null,
  lastCommandStatus: null,
  loading: false,
  error: null,
};

// Async Thunks
export const fetchManifolds = createAsyncThunk(
  'manifolds/fetchManifolds',
  async (params: { status?: string; page?: number; limit?: number } = {}) => {
    const queryParams = new URLSearchParams();
    if (params.status) queryParams.append('status', params.status);
    if (params.page) queryParams.append('page', params.page.toString());
    if (params.limit) queryParams.append('limit', params.limit.toString());

    const url = `${API_ENDPOINTS.MANIFOLDS}${queryParams.toString() ? '?' + queryParams.toString() : ''}`;
    const response = await apiFetch(url);

    if (!response.ok) {
      throw new Error('Failed to fetch manifolds');
    }

    const data = await response.json();
    return data.manifolds || data;
  }
);

export const fetchManifoldDetail = createAsyncThunk(
  'manifolds/fetchManifoldDetail',
  async (manifoldId: string) => {
    const response = await apiFetch(API_ENDPOINTS.MANIFOLD_DETAIL(manifoldId));

    if (!response.ok) {
      throw new Error('Failed to fetch manifold details');
    }

    return response.json();
  }
);

export const createManifold = createAsyncThunk(
  'manifolds/createManifold',
  async (
    manifoldData: {
      name: string;
      esp32DeviceId: string;
      specifications?: Partial<Manifold['specifications']>;
      installationDetails?: Partial<Manifold['installationDetails']>;
      gpioPins?: number[];
    }
  ) => {
    const response = await apiFetch(API_ENDPOINTS.MANIFOLDS, {
      method: 'POST',
      headers: {
        'Content-Type': 'application/json',
      },
      body: JSON.stringify(manifoldData),
    });

    if (!response.ok) {
      const error = await response.json();
      throw new Error(error.message || 'Failed to create manifold');
    }

    return response.json();
  }
);

export const updateManifold = createAsyncThunk(
  'manifolds/updateManifold',
  async (
    { manifoldId, data }: { manifoldId: string; data: Partial<Manifold> }
  ) => {
    const response = await apiFetch(API_ENDPOINTS.MANIFOLD_DETAIL(manifoldId), {
      method: 'PUT',
      headers: {
        'Content-Type': 'application/json',
      },
      body: JSON.stringify(data),
    });

    if (!response.ok) {
      throw new Error('Failed to update manifold');
    }

    return response.json();
  }
);

export const deleteManifold = createAsyncThunk(
  'manifolds/deleteManifold',
  async (manifoldId: string) => {
    const response = await apiFetch(API_ENDPOINTS.MANIFOLD_DETAIL(manifoldId), {
      method: 'DELETE',
    });

    if (!response.ok) {
      throw new Error(await serverReason(response, 'Failed to delete manifold'));
    }

    return manifoldId;
  }
);

export const sendValveCommand = createAsyncThunk(
  'manifolds/sendValveCommand',
  async (
    { valveId, action, durationSec }: { valveId: string; action: 'ON'; durationSec: number } | { valveId: string; action: 'OFF'; durationSec?: undefined }
  ) => {
    const response = await apiFetch(API_ENDPOINTS.VALVE_COMMAND(valveId), {
      method: 'POST',
      headers: {
        'Content-Type': 'application/json',
      },
      body: JSON.stringify(action === 'ON' ? { action, duration: durationSec } : { action }),
    });

    if (!response.ok) throw new Error(await serverReason(response, 'Failed to send valve command'));

    return { valveId, action, ...(await response.json()) };
  }
);

/** "Checked on site, valve is closed": clears an unconfirmed OFF on the server; sends no command. */
export const confirmValveClosed = createAsyncThunk('manifolds/confirmValveClosed', async (valveId: string) => {
  const response = await apiFetch(API_ENDPOINTS.VALVE_CONFIRM_CLOSED(valveId), {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({ confirm: true }),
  });
  if (!response.ok) throw new Error(await serverReason(response, 'Could not save the site check'));
  return (await response.json()) as { valveId: string; siteCheckedAt: string };
});

export const createSchedule = createAsyncThunk(
  'manifolds/createSchedule',
  async (
    {
      valveId,
      cronExpression,
      action,
      duration,
      enabled,
      startAt,
      endAt,
    }: {
      valveId: string;
      cronExpression: string;
      action: 'ON' | 'OFF';
      duration?: number;
      enabled?: boolean;
      startAt?: string;
      endAt?: string;
    }
  ) => {
    const response = await apiFetch(API_ENDPOINTS.VALVE_SCHEDULES(valveId), {
      method: 'POST',
      headers: {
        'Content-Type': 'application/json',
      },
      body: JSON.stringify({ cronExpression, action, duration, enabled, startAt, endAt }),
    });

    if (!response.ok) {
      throw new Error('Failed to create schedule');
    }

    return { valveId, ...(await response.json()) };
  }
);

export const updateSchedule = createAsyncThunk(
  'manifolds/updateSchedule',
  async (
    {
      valveId,
      scheduleId,
      data,
    }: {
      valveId: string;
      scheduleId: string;
      data: Partial<Schedule>;
    }
  ) => {
    const response = await apiFetch(API_ENDPOINTS.VALVE_SCHEDULE_DETAIL(valveId, scheduleId), {
      method: 'PUT',
      headers: {
        'Content-Type': 'application/json',
      },
      body: JSON.stringify(data),
    });

    if (!response.ok) {
      const error = await response.json().catch(() => ({ message: 'Failed to update schedule' }));
      throw new Error(error.message || 'Failed to update schedule');
    }

    const payload = await response.json();
    return { valveId, scheduleId, schedule: payload.schedule };
  }
);

export const deleteSchedule = createAsyncThunk(
  'manifolds/deleteSchedule',
  async (
    { valveId, scheduleId }: { valveId: string; scheduleId: string }
  ) => {
    const response = await apiFetch(API_ENDPOINTS.VALVE_SCHEDULE_DETAIL(valveId, scheduleId), {
      method: 'DELETE',
    });

    if (!response.ok) {
      const error = await response.json().catch(() => ({ message: 'Failed to delete schedule' }));
      throw new Error(error.message || 'Failed to delete schedule');
    }

    return { valveId, scheduleId };
  }
);

export const acknowledgeAlarm = createAsyncThunk(
  'manifolds/acknowledgeAlarm',
  async (
    { valveId, alarmId }: { valveId: string; alarmId: string }
  ) => {
    const response = await apiFetch(API_ENDPOINTS.VALVE_ALARM_ACKNOWLEDGE(valveId, alarmId), {
      method: 'POST',
    });

    if (!response.ok) {
      throw new Error('Failed to acknowledge alarm');
    }

    return { valveId, alarmId };
  }
);

export const updateValveMode = createAsyncThunk(
  'manifolds/updateValveMode',
  async (
    { valveId, mode }: { valveId: string; mode: 'AUTO' | 'MANUAL' }
  ) => {
    const response = await apiFetch(`${API_ENDPOINTS.VALVE_DETAIL(valveId)}/mode`, {
      method: 'PATCH',
      headers: {
        'Content-Type': 'application/json',
      },
      body: JSON.stringify({ mode }),
    });

    if (!response.ok) {
      const error = await response.json().catch(() => ({ message: 'Failed to update valve mode' }));
      throw new Error(error.message || 'Failed to update valve mode');
    }

    return { valveId, mode };
  }
);

export const updateValveAlarmConfig = createAsyncThunk(
  'manifolds/updateValveAlarmConfig',
  async (
    {
      valveId,
      alarmConfig,
    }: {
      valveId: string;
      alarmConfig: {
        enabled: boolean;
        ruleType: 'THRESHOLD' | 'STATUS';
        metric: 'pressure' | 'flow' | 'runtime' | 'status';
        operator: '>' | '<' | '>=' | '<=' | '==' | '!=';
        threshold?: number;
        triggerStatus?: 'FAULT' | 'OFF';
        severity?: 'INFO' | 'WARNING' | 'CRITICAL';
        notify: boolean;
      };
    }
  ) => {
    const response = await apiFetch(`${API_ENDPOINTS.VALVE_DETAIL(valveId)}/alarm-config`, {
      method: 'PATCH',
      headers: {
        'Content-Type': 'application/json',
      },
      body: JSON.stringify(alarmConfig),
    });

    if (!response.ok) {
      const error = await response.json().catch(() => ({ message: 'Failed to update valve alarm config' }));
      throw new Error(error.message || 'Failed to update valve alarm config');
    }

    const data = await response.json();
    return { valveId, alarmConfig: data.alarmConfig || alarmConfig };
  }
);

export const updateValveTimer = createAsyncThunk(
  'manifolds/updateValveTimer',
  async (
    { valveId, autoOffDurationSec }: { valveId: string; autoOffDurationSec: number }
  ) => {
    const response = await apiFetch(`${API_ENDPOINTS.VALVE_DETAIL(valveId)}/timer`, {
      method: 'PATCH',
      headers: {
        'Content-Type': 'application/json',
      },
      body: JSON.stringify({ autoOffDurationSec }),
    });

    if (!response.ok) {
      const error = await response.json().catch(() => ({ message: 'Failed to update valve timer' }));
      throw new Error(error.message || 'Failed to update valve timer');
    }

    return { valveId, autoOffDurationSec };
  }
);

export const resolveAlarm = createAsyncThunk(
  'manifolds/resolveAlarm',
  async (
    { valveId, alarmId }: { valveId: string; alarmId: string }
  ) => {
    const response = await apiFetch(API_ENDPOINTS.VALVE_ALARM_RESOLVE(valveId, alarmId), {
      method: 'POST',
    });
    if (!response.ok) throw new Error('Failed to resolve alarm');
    return { valveId, alarmId };
  }
);

export const updateValve = createAsyncThunk(
  'manifolds/updateValve',
  async (
    { valveId, data }: { valveId: string; data: Record<string, unknown> }
  ) => {
    const response = await apiFetch(API_ENDPOINTS.VALVE_DETAIL(valveId), {
      method: 'PUT',
      headers: {
        'Content-Type': 'application/json',
      },
      body: JSON.stringify(data),
    });

    if (!response.ok) {
      const error = await response.json().catch(() => ({ message: 'Failed to update valve' }));
      throw new Error(error.message || 'Failed to update valve');
    }

    const result = await response.json();
    return { valveId, valve: result.valve || result };
  }
);

const manifoldSlice = createSlice({
  name: 'manifolds',
  initialState,
  reducers: {
    setSelectedManifold: (state, action) => {
      state.selectedManifold = action.payload;
    },
    updateValveStatus: (state, action) => {
      const { manifoldId, valves: valveUpdates } = action.payload ?? {};
      if (!manifoldId || !Array.isArray(valveUpdates)) return;
      const manifoldKey =
        Object.keys(state.valves).find((key) => {
          const manifold = state.manifolds.find((m) => m._id === key);
          return manifold?.manifoldId === manifoldId;
        }) || manifoldId;

      // Update valves in state
      if (state.valves[manifoldKey]) {
        valveUpdates.forEach((update: { valveNumber: number; status: 'ON' | 'OFF' | 'FAULT'; unconfirmed?: boolean }) => {
          const valve = state.valves[manifoldKey].find(
            (v) => v.valveNumber === update.valveNumber
          );
          if (valve) {
            valve.operationalData.currentStatus = update.status;
            // The server marks an OFF that does not count as a confirmation: keep what is waiting.
            if (update.unconfirmed) {
              valve.operationalData.reportedAt = undefined;   // shown as "Not confirmed"
              return;
            }
            valve.operationalData.reportedStatus = update.status;
            valve.operationalData.reportedAt = new Date().toISOString();
            valve.operationalData.siteCheckedAt = undefined;   // the board's own report is newer
            if (update.status === 'OFF') clearPending(valve);
            // The controller now reports what was asked for: nothing is pending.
            if (valve.operationalData.requestedStatus === update.status) {
              valve.operationalData.requestedStatus = undefined;
            }
          }
        });
      }

      // Update selected manifold if it matches
      if (
        state.selectedManifold &&
        state.selectedManifold.manifoldId === manifoldId
      ) {
        // Trigger re-render by updating timestamp
        state.selectedManifold.updatedAt = new Date().toISOString();
      }
    },
    // Accepts the `manifoldOnline` socket payload as is: { manifoldId, isOnline, status? }.
    updateManifoldStatus: (state, action: PayloadAction<{ manifoldId: string; status?: Manifold['status']; isOnline?: boolean }>) => {
      const { manifoldId } = action.payload;
      const status = action.payload.status ?? (action.payload.isOnline ? 'Active' : 'Offline');
      const manifold = state.manifolds.find((m) => m.manifoldId === manifoldId);
      if (manifold) {
        manifold.status = status;
      }
      if (
        state.selectedManifold &&
        state.selectedManifold.manifoldId === manifoldId
      ) {
        state.selectedManifold.status = status;
      }
    },
    commandAcknowledged: (state, action: PayloadAction<{ commandId: string; manifoldId: string; timestamp?: string }>) => {
      const { commandId, manifoldId, timestamp } = action.payload;
      state.lastCommandAck = { commandId, manifoldId, at: timestamp ?? new Date().toISOString() };
    },
    /** A command FAILED or EXPIRED: drop the pending request so the UI shows the reported state. */
    commandStatusUpdate: (state, action: PayloadAction<CommandStatusEvent>) => {
      const event = action.payload;
      if (!event || typeof event.commandId !== 'string') return;
      state.lastCommandStatus = event;
      if (event.status !== 'FAILED' && event.status !== 'EXPIRED') return;
      const offNotConfirmed = !!event.message?.startsWith('OFF not confirmed');
      Object.values(state.valves).forEach((valveList) => {
        const valve = valveList.find((v) => v._id === event.valveId);
        if (!valve) return;
        valve.operationalData.requestedStatus = undefined;
        if (offNotConfirmed) valve.operationalData.offAlarmAt = event.timestamp ?? new Date().toISOString();
        // The board refused an ON for a valve that was OFF: it is still OFF.
        if (event.status === 'FAILED' && event.action === 'ON' && valve.operationalData.currentStatus === 'OFF') clearPending(valve);
      });
      if (offNotConfirmed) {
        state.error = event.message as string;
        return;
      }
      const verb = event.status === 'FAILED' ? 'failed' : 'timed out';
      state.error = `Valve ${event.valveNumber ?? ''} ${event.action ?? ''} command ${verb}${event.message ? `: ${event.message}` : ''}`
        .replace(/\s+/g, ' ');
    },
    updateDeviceSensorData: (state, action: PayloadAction<DeviceSensorData>) => {
      state.sensorData[action.payload.deviceId] = action.payload;
    },
    clearError: (state) => {
      state.error = null;
    },
  },
  extraReducers: (builder) => {
    builder
      // Fetch Manifolds
      .addCase(fetchManifolds.pending, (state) => {
        state.loading = true;
        state.error = null;
      })
      .addCase(fetchManifolds.fulfilled, (state, action) => {
        state.loading = false;
        state.manifolds = action.payload;
      })
      .addCase(fetchManifolds.rejected, (state, action) => {
        state.loading = false;
        state.error = action.error.message || 'Failed to fetch manifolds';
      })

      // Fetch Manifold Detail
      .addCase(fetchManifoldDetail.pending, (state) => {
        state.loading = true;
        state.error = null;
      })
      .addCase(fetchManifoldDetail.fulfilled, (state, action) => {
        state.loading = false;
        const { manifold, valves, components } = action.payload;

        state.selectedManifold = manifold;

        // Store valves and components indexed by manifold ID
        if (valves) {
          state.valves[manifold._id] = valves;
        }
        if (components) {
          state.components[manifold._id] = components;
        }

        // Update manifold in list if it exists
        const index = state.manifolds.findIndex((m) => m._id === manifold._id);
        if (index !== -1) {
          state.manifolds[index] = manifold;
        } else {
          state.manifolds.push(manifold);
        }
      })
      .addCase(fetchManifoldDetail.rejected, (state, action) => {
        state.loading = false;
        state.error = action.error.message || 'Failed to fetch manifold details';
      })

      // Create Manifold
      .addCase(createManifold.fulfilled, (state, action) => {
        const { manifold, valves } = action.payload;
        state.manifolds.push(manifold);

        // Add created valves to state
        if (valves) {
          state.valves[manifold._id] = valves;
        }
      })
      .addCase(createManifold.rejected, (state, action) => {
        state.error = action.error.message || 'Failed to create manifold';
      })

      // Update Manifold
      .addCase(updateManifold.fulfilled, (state, action) => {
        const { manifold } = action.payload;
        const index = state.manifolds.findIndex((m) => m._id === manifold._id);
        if (index !== -1) {
          state.manifolds[index] = manifold;
        }
        if (state.selectedManifold && state.selectedManifold._id === manifold._id) {
          state.selectedManifold = manifold;
        }
      })

      // Delete Manifold
      .addCase(deleteManifold.fulfilled, (state, action) => {
        const manifoldId = action.payload;
        state.manifolds = state.manifolds.filter((m) => m._id !== manifoldId);

        // Clean up valves and components
        delete state.valves[manifoldId];
        delete state.components[manifoldId];

        if (state.selectedManifold && state.selectedManifold._id === manifoldId) {
          state.selectedManifold = null;
        }
      })

      // Send Valve Command
      .addCase(sendValveCommand.pending, (state) => {
        state.error = null;
      })
      .addCase(sendValveCommand.fulfilled, (state, action) => {
        const { valveId, action: valveAction, requestedAt, autoOffAt } = action.payload;

        Object.values(state.valves).forEach((valveList) => {
          const valve = valveList.find((v) => v._id === valveId);
          if (valve) {
            // SCADA-02: a sent command is only a request. currentStatus changes when
            // the controller reports (manifoldStatus), never optimistically here.
            const op = valve.operationalData;
            const at = requestedAt ?? new Date().toISOString();
            op.requestedStatus = valveAction;
            op.requestedAt = at;
            op.autoOffAt = valveAction === 'ON' ? autoOffAt : undefined;
            // Shown as "Not confirmed" until the board answers.
            if (valveAction === 'ON') op.onSince ??= at;
            op.offPendingSince = valveAction === 'OFF' ? op.offPendingSince ?? at : undefined;
            if (valveAction === 'ON') op.offAlarmAt = undefined;
            valve.operationalData.cycleCount += 1;
          }
        });
      })
      .addCase(sendValveCommand.rejected, (state, action) => {
        const { valveId, action: valveAction } = action.meta.arg;
        const valve = Object.values(state.valves).flat().find((v) => v._id === valveId);
        const reason = `${valve ? `Valve ${valve.valveNumber} ` : ''}${valveAction}: ${action.error.message || 'Failed to send valve command'}`;
        state.error = state.error ? `${state.error}\n${reason}` : reason;   // one line per valve of a batch
      })

      .addCase(confirmValveClosed.fulfilled, (state, action) => {
        const valve = Object.values(state.valves).flat().find((v) => v._id === action.payload.valveId);
        if (!valve) return;
        clearPending(valve);
        valve.operationalData.requestedStatus = undefined;
        valve.operationalData.siteCheckedAt = action.payload.siteCheckedAt;
        valve.operationalData.reportedAt = undefined;   // older than the check (browser and server clocks differ)
      })

      .addCase(deleteManifold.rejected, (state, action) => {
        state.error = action.error.message || 'Failed to delete manifold';
      })

      // Create Schedule
      .addCase(createSchedule.fulfilled, (state, action) => {
        const { valveId, schedule } = action.payload;

        // Add schedule to valve
        Object.values(state.valves).forEach((valveList) => {
          const valve = valveList.find((v) => v._id === valveId);
          if (valve && schedule) {
            valve.schedules.push(schedule);
          }
        });
      })
      .addCase(updateSchedule.fulfilled, (state, action) => {
        const { valveId, scheduleId, schedule } = action.payload;
        Object.values(state.valves).forEach((valveList) => {
          const valve = valveList.find((v) => v._id === valveId);
          if (!valve) return;
          const idx = valve.schedules.findIndex((s) => s.scheduleId === scheduleId);
          if (idx !== -1 && schedule) {
            valve.schedules[idx] = schedule;
          }
        });
      })
      .addCase(deleteSchedule.fulfilled, (state, action) => {
        const { valveId, scheduleId } = action.payload;
        Object.values(state.valves).forEach((valveList) => {
          const valve = valveList.find((v) => v._id === valveId);
          if (!valve) return;
          valve.schedules = valve.schedules.filter((s) => s.scheduleId !== scheduleId);
        });
      })

      // Acknowledge Alarm
      .addCase(acknowledgeAlarm.fulfilled, (state, action) => {
        const { valveId, alarmId } = action.payload;

        // Mark alarm as acknowledged
        Object.values(state.valves).forEach((valveList) => {
          const valve = valveList.find((v) => v._id === valveId);
          if (valve) {
            const alarm = valve.alarms.find((a) => a.alarmId === alarmId);
            if (alarm) {
              alarm.acknowledged = true;
              alarm.acknowledgedAt = new Date().toISOString();
            }
          }
        });
      })
      // Update valve mode
      .addCase(updateValveMode.fulfilled, (state, action) => {
        const { valveId, mode } = action.payload;
        Object.values(state.valves).forEach((valveList) => {
          const valve = valveList.find((v) => v._id === valveId);
          if (valve) {
            valve.operationalData.mode = mode;
          }
        });
      })
      // Update valve alarm config
      .addCase(updateValveAlarmConfig.fulfilled, (state, action) => {
        const { valveId, alarmConfig } = action.payload;
        Object.values(state.valves).forEach((valveList) => {
          const valve = valveList.find((v) => v._id === valveId);
          if (valve) {
            valve.alarmConfig = alarmConfig;
          }
        });
      })
      // Update valve timer
      .addCase(updateValveTimer.fulfilled, (state, action) => {
        const { valveId, autoOffDurationSec } = action.payload;
        Object.values(state.valves).forEach((valveList) => {
          const valve = valveList.find((v) => v._id === valveId);
          if (valve) {
            valve.operationalData.autoOffDurationSec = autoOffDurationSec;
          }
        });
      })
      // Resolve alarm
      .addCase(resolveAlarm.fulfilled, (state, action) => {
        const { valveId, alarmId } = action.payload;
        Object.values(state.valves).forEach((valveList) => {
          const valve = valveList.find((v) => v._id === valveId);
          if (valve) {
            const alarm = valve.alarms.find((a) => a.alarmId === alarmId);
            if (alarm) {
              alarm.resolved = true;
              alarm.resolvedAt = new Date().toISOString();
              alarm.acknowledged = true;
              if (!alarm.acknowledgedAt) {
                alarm.acknowledgedAt = new Date().toISOString();
              }
            }
          }
        });
      })
      // Update valve (general config)
      .addCase(updateValve.fulfilled, (state, action) => {
        const { valveId, valve: updatedData } = action.payload;
        Object.values(state.valves).forEach((valveList) => {
          const idx = valveList.findIndex((v) => v._id === valveId);
          if (idx !== -1 && updatedData) {
            valveList[idx] = { ...valveList[idx], ...updatedData };
          }
        });
      })
      .addCase(updateValve.rejected, (state, action) => {
        state.error = action.error.message || 'Failed to update valve';
      });
  },
});

export const {
  setSelectedManifold,
  updateValveStatus,
  updateManifoldStatus,
  commandAcknowledged,
  commandStatusUpdate,
  updateDeviceSensorData,
  clearError,
} = manifoldSlice.actions;

export default manifoldSlice.reducer;
