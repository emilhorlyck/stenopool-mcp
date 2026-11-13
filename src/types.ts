/**
 * Device records, shaped like Tidepool's data model because Stenopool is built
 * on Tidepool. Glucose is always mmol/L. Only `cbg` was checked field by field
 * against Tidepool's docs; the other shapes need confirming on real Stenopool data.
 */

export type RecordType =
  | 'cbg'
  | 'smbg'
  | 'basal'
  | 'bolus'
  | 'wizard'
  | 'food'
  | 'deviceEvent'
  | 'upload';

export interface DeviceRecord {
  type: string;
  /** ISO 8601, UTC. */
  time: string;
  id?: string;
  deviceId?: string;
  uploadId?: string;
  subType?: string;
  /** cbg, smbg: mmol/L. */
  value?: number;
  /** basal: U/h. */
  rate?: number;
  /** basal: milliseconds. */
  duration?: number;
  deliveryType?: string;
  /** bolus: delivered units. */
  normal?: number;
  extended?: number;
  /** wizard: grams. */
  carbInput?: number;
  /** food */
  nutrition?: { carbohydrate?: { net?: number } };
  /** deviceEvent */
  alarmType?: string;
  primeTarget?: string;
  /** upload */
  deviceModel?: string;
  deviceManufacturers?: string[];
  deviceTags?: string[];
}

export interface FetchQuery {
  types: RecordType[];
  start: Date;
  end: Date;
}

export interface DataSource {
  readonly mode: 'demo' | 'live';
  fetch(query: FetchQuery): Promise<DeviceRecord[]>;
}
