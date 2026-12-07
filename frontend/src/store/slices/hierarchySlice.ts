/**
 * Project → Plant → Site tree (Phase 2B) and the GLOBAL hierarchy filter shared by the
 * Dashboard and the 4G Controllers registry (selecting a project there keeps it selected here).
 */
import { createAsyncThunk, createSlice, PayloadAction } from '@reduxjs/toolkit';
import { API_ENDPOINTS } from '@/lib/config';
import { apiFetch } from '@/lib/apiFetch';
import { describeApiError } from '@/lib/controllerStatus';
import { jsonHeaders } from '@/store/slices/controllerSlice';
import {
  EMPTY_SCOPE, HierarchyScope, HierarchyTree, changeScope, pickTree, reconcileScope,
} from '@/lib/hierarchy';

export interface HierarchyState {
  tree: HierarchyTree | null;
  loading: boolean;
  loaded: boolean;
  error: { status: number | null; message: string } | null;
  scope: HierarchyScope;
}

const initialState: HierarchyState = { tree: null, loading: false, loaded: false, error: null, scope: EMPTY_SCOPE };

/** GET /api/hierarchy/tree — read-only, scoped by the backend. */
export const fetchHierarchyTree = createAsyncThunk<HierarchyTree, void, { rejectValue: { status: number | null; message: string } }>(
  'hierarchy/fetchTree',
  async (_, { rejectWithValue }) => {
    let res: Response;
    try {
      res = await apiFetch(API_ENDPOINTS.HIERARCHY_TREE, { headers: jsonHeaders(), cache: 'no-store' });
    } catch {
      return rejectWithValue({ status: null, message: describeApiError(null) });
    }
    if (!res.ok) return rejectWithValue({ status: res.status, message: describeApiError(res.status) });
    try {
      const body = await res.json();
      if (!Array.isArray(body?.projects)) throw new Error('bad shape');
      return pickTree(body);
    } catch {
      return rejectWithValue({ status: res.status, message: 'The server returned an unexpected response.' });
    }
  },
);

const hierarchySlice = createSlice({
  name: 'hierarchy',
  initialState,
  reducers: {
    hierarchyScopeChanged(state, action: PayloadAction<{ level: keyof HierarchyScope; value: string }>) {
      state.scope = changeScope(state.scope, action.payload.level, action.payload.value, state.tree);
    },
    hierarchyScopeReset(state) {
      state.scope = EMPTY_SCOPE;
    },
  },
  extraReducers: (b) => {
    b.addCase(fetchHierarchyTree.pending, (s) => { s.loading = true; })
      .addCase(fetchHierarchyTree.fulfilled, (s, a) => {
        s.tree = a.payload;
        s.scope = reconcileScope(s.scope, a.payload);
        s.loading = false;
        s.loaded = true;
        s.error = null;
      })
      .addCase(fetchHierarchyTree.rejected, (s, a) => {
        s.loading = false;
        s.error = a.payload ?? { status: null, message: describeApiError(null) };
      });
  },
});

export const { hierarchyScopeChanged, hierarchyScopeReset } = hierarchySlice.actions;
export default hierarchySlice.reducer;
