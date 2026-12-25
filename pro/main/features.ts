/**
 * The extension's features, by the name its IPC registers under (core passes
 * the name back through `ipcFor` and knows none of them).
 */
export type ProFeature =
  // The switches of the built-in browser, device tab and usage insights.
  | 'builtinTools'
  | 'updates'
  | 'overview'
  | 'pipelines'
  | 'commands'
  | 'tasks'
  | 'jira'
  | 'integrations'
  | 'changes'
  | 'ship'
  | 'remote'
  | 'chat'
  | 'browser'
  // `d0` itself: the dispatcher's own
  // IPC - the activity list, Undo, Keep - and every namespace past the
  // browser, each of which also asks its own feature.
  | 'agentTools'
  // The device tab: iOS simulators and Android devices.
  //
  | 'devices'
  | 'usage';
