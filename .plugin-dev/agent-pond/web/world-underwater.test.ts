// @vitest-environment node
import * as THREE from 'three'
import { describe, expect, it } from 'vitest'
import { buildFisheryScenePlacements } from './atoll-layout.ts'
import { createAtollMaterialLibrary } from './pbr-textures.ts'
import { createXishaUnderwaterWorld } from './world-underwater.ts'
import { createUnderwaterOpticsSystem } from './underwater-optics.ts'

describe('Xisha underwater world surface gating', () => {
  it('hides the underwater scene graph and skips fish matrix updates when above water, and activates on dive', () => {
    const { islands } = buildFisheryScenePlacements('xisha', [])
    const terrainIslands = islands.filter((i) => i.kind !== 'construction')
    const mats = createAtollMaterialLibrary()
    const optics = createUnderwaterOpticsSystem()
    const underwater = createXishaUnderwaterWorld(
      terrainIslands,
      mats,
      optics.applyToMaterial,
    )

    try {
      const wildlifeGroup = underwater.group.getObjectByName('xisha-reef-wildlife')
      expect(wildlifeGroup).toBeDefined()

      // Find an instanced swimming fish school inside wildlifeGroup
      let firstFishBatch: THREE.InstancedMesh | null = null
      wildlifeGroup!.traverse((obj: THREE.Object3D) => {
        if (!firstFishBatch && obj instanceof THREE.InstancedMesh && obj.count >= 50) {
          firstFishBatch = obj
        }
      })
      expect(firstFishBatch).not.toBeNull()

      const surfaceCam = new THREE.Vector3(18, 28, 32)
      const beforeVersion = firstFishBatch!.instanceMatrix.version

      // Above water (isDiving=false, underwaterBlend=0): must hide root and skip updates
      underwater.update(1.0, 0.016, {
        diverPos: surfaceCam,
        isDiving: false,
        underwaterBlend: 0,
        mood: 'atoll',
      })
      expect(underwater.group.visible).toBe(false)
      expect(firstFishBatch!.instanceMatrix.version).toBe(beforeVersion)

      // Diving underwater (isDiving=true): must become visible and animate fish schools
      const diverPos = new THREE.Vector3(6, -6.5, 8)
      underwater.update(1.05, 0.016, {
        diverPos,
        isDiving: true,
        underwaterBlend: 1,
        mood: 'atoll',
      })
      expect(underwater.group.visible).toBe(true)
      expect(firstFishBatch!.instanceMatrix.version).toBeGreaterThan(beforeVersion)

      // Surfacing back up: immediately hides root and stops updating matrices
      const afterDiveVersion = firstFishBatch!.instanceMatrix.version
      underwater.update(1.1, 0.016, {
        diverPos: surfaceCam,
        isDiving: false,
        underwaterBlend: 0,
        mood: 'atoll',
      })
      expect(underwater.group.visible).toBe(false)
      expect(firstFishBatch!.instanceMatrix.version).toBe(afterDiveVersion)
    } finally {
      underwater.dispose()
      mats.dispose()
    }
  })
})
