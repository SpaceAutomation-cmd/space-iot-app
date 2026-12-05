import { useRole } from '@/hooks/useRole';
import { canControlEquipment } from '@/lib/equipmentControl';

/** True when the signed-in user's role may operate field equipment (UI hint; the backend enforces it). */
export function useCanControlEquipment(): boolean {
  const { role } = useRole();
  return canControlEquipment(role);
}
