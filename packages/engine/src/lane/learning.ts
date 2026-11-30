// The import's test run learns the writes its steps send (PortalPolicy.learnWrites). Not exported from the package:
// only lane/draft.ts marks a task, and runTask drops learnWrites from every task it does not find here.

/** Tasks lane/draft.ts built for an import's test run. */
export const learningTasks = new WeakSet<object>();
