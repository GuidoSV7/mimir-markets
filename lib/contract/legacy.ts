/**
 * Legacy contract helpers kept for the dashboard import path.
 *
 * The read helpers live in `lib/contract.ts`; this module only re-exports them.
 */

export {
  didUserLoseVS,
  didUserWinVS,
  getAllVSSnapshot,
  getUserVSSnapshot,
  getVSUserWinAmount,
  type VSData,
} from "../contract";
