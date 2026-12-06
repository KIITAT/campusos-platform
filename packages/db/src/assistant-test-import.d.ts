// The query suffix gives the assistant test a second instance of the client.
declare module '*/client?second-copy' {
  const client: typeof import('./client')
  export = client
}
