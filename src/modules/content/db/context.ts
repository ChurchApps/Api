import { demoStore } from "../../../shared/infrastructure/demo/ChurchStore.js";

export function isSqlite() {
  return demoStore()?.current()?.sqlite === true;
}
