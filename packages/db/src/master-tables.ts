import type { MasterEntity } from '@avicenna/contracts';
import {
  plants,
  lines,
  parts,
  customers,
  customerParts,
  customerLabelFormats,
  driverDestinations,
  suppliers,
  machines,
  toolings,
  toolingParts,
  locations,
  ngMasters,
  partPairings,
  partProcesses,
  routeProcesses,
  kanbans,
  programNumbers,
  workTimes,
  workBreaks,
  stopReasons,
  processGroups,
  processTypes,
} from './schema/index';

/**
 * Pemetaan kunci entitas master ke tabel Drizzle-nya.
 *
 * Dipisah dari definisi entitas di @avicenna/contracts supaya paket kontrak
 * tetap bebas dari ketergantungan pada database — kontrak dipakai juga oleh
 * browser, dan tidak boleh menyeret driver MySQL ke sana.
 */
export const MASTER_TABLES = {
  plants,
  lines,
  parts,
  customers,
  'customer-parts': customerParts,
  'customer-label-formats': customerLabelFormats,
  'driver-destinations': driverDestinations,
  suppliers,
  machines,
  toolings,
  'tooling-parts': toolingParts,
  locations,
  'ng-masters': ngMasters,
  'part-pairings': partPairings,
  'part-processes': partProcesses,
  'route-processes': routeProcesses,
  'process-types': processTypes,
  'process-groups': processGroups,
  kanbans,
  'program-numbers': programNumbers,
  'work-times': workTimes,
  'work-breaks': workBreaks,
  'stop-reasons': stopReasons,
} as const;

export type MasterTable = (typeof MASTER_TABLES)[MasterEntity];

export function getMasterTable(entity: MasterEntity): MasterTable {
  return MASTER_TABLES[entity];
}
