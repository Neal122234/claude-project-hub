export type HubSession = { id: string; title: string; state: string; last: string; link: string; nested: boolean }
export type HubProject = {
  name: string
  domain: string
  main: string
  goal: string
  now: string
  next: string[]
  decide: string[]
  sessions: HubSession[]
  heat: number[]
  have: HubItem[]
  deps: HubItem[]
  branches: HubItem[]
  done: HubDone[]
}
export type HubItem = { name: string; detail: string }
export type HubDone = { item: string; at: number }
export type HubUndo = { path: string; before: string; item: string }
export type HubDeadline = { label: string; date: string; days: number }
export type HubSnapshot = {
  at: number
  current: string
  projects: HubProject[]
  loose: HubSession[]
  deadlines: HubDeadline[]
  error: string
}

declare module 'claude-code' {
  interface PluginState {
    'project-hub': { snap: Shaped<HubSnapshot>; filed: Shaped<boolean>; open: Shaped<string[]>; undo: Shaped<HubUndo | null> }
  }
}
