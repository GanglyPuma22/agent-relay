import { BUILD } from "../version.ts";

/** `hub version` */
export function run(): number {
  console.log(`hub ${BUILD}`);
  return 0;
}
