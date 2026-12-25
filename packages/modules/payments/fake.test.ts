import { after, before } from 'node:test'
import { gatewayContract } from './testing/contract'
import { startFake } from './testing/fake-gateway'

let fake: Awaited<ReturnType<typeof startFake>>
before(async () => { fake = await startFake() })
after(() => fake.close())

gatewayContract(() => fake)
