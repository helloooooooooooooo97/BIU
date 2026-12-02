import { cleanup, render } from '@testing-library/react'
import assert from 'node:assert/strict'
import { afterEach, test } from 'vitest'
import { BrandCornerMascot } from './brand-mascot.tsx'

afterEach(() => {
  cleanup()
})

test('BrandCornerMascot renders nothing when there is no agent and no custom face', () => {
  const { container } = render(<BrandCornerMascot agents={[]} activeId="missing-session" />)
  assert.equal(container.innerHTML, '')
  assert.equal(container.querySelector('[data-testid="brand-mascot"]'), null)
  assert.equal(container.querySelector('[data-testid="brand-corner-mascot"]'), null)
})

test('BrandCornerMascot renders the agent mascot when an agent exists', () => {
  const { container } = render(
    <BrandCornerMascot
      agents={[{ id: 'agent-1', title: '研究员', mascot: { shape: 'blob', color: '#4f46e5' } }]}
      activeId="agent-1"
    />,
  )
  assert.ok(container.querySelector('[data-testid="brand-corner-mascot"]'))
  assert.equal(container.querySelector('[data-testid="brand-mascot"]'), null)
})
