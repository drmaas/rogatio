import {
  disableSingleFlightGuardsForTest,
  disableStartCancelChecksForTest,
} from "../packages/extension/src/native-lifecycle-guard-seams.js";

const mutation = process.env.ROGATIO_GUARD_MUTATION;
if (mutation === "single-flight") {
  disableSingleFlightGuardsForTest();
}
if (mutation === "cancel-checks") {
  disableStartCancelChecksForTest();
}
