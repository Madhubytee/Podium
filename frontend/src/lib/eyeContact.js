// Body language, measured live in the browser with MediaPipe while you talk. The video never
// leaves your computer: only small per-sample measurements are sent with the take's audio, and
// the server (analyzers/vision.py: summarize_samples) turns them into eye contact, smiles,
// gestures, and sway, with the same thresholds it used for video frames.

import { FaceLandmarker, FilesetResolver, HandLandmarker, PoseLandmarker } from '@mediapipe/tasks-vision'

const WASM = 'https://cdn.jsdelivr.net/npm/@mediapipe/tasks-vision@1.2.0/wasm'
const MODELS = {
  face: 'https://storage.googleapis.com/mediapipe-models/face_landmarker/face_landmarker/float16/1/face_landmarker.task',
  pose: 'https://storage.googleapis.com/mediapipe-models/pose_landmarker/pose_landmarker_lite/float16/1/pose_landmarker_lite.task',
  hand: 'https://storage.googleapis.com/mediapipe-models/hand_landmarker/hand_landmarker/float16/1/hand_landmarker.task',
}
// Same thresholds as analyzers/vision.py, which also sampled at 5 per second.
const TICK_MS = 200
const YAW_OK = 15
const PITCH_OK = 12
const SMILE = 0.4
const ANIMATED_DELTA = 0.02
const WRIST_MOVE = 0.02
const METER_SAMPLES = 50 // the live meter shows the last ~10 seconds

// MediaPipe's WASM prints an informational "INFO: Created TensorFlow Lite XNNPACK delegate" line
// through console.error. Drop just that line so real errors stay visible.
const consoleError = console.error
console.error = (...args) => {
  if (typeof args[0] === 'string' && args[0].startsWith('INFO: Created TensorFlow Lite')) return
  consoleError(...args)
}

let landmarkersPromise

// Loads the three models once (a few MB, cached by the browser). Call early to warm up.
export function preloadTracking() {
  landmarkersPromise ??= FilesetResolver.forVisionTasks(WASM).then(async (fileset) => {
    const base = (url) => ({ modelAssetPath: url, delegate: 'GPU' })
    const [face, pose, hand] = await Promise.all([
      FaceLandmarker.createFromOptions(fileset, {
        baseOptions: base(MODELS.face), runningMode: 'VIDEO', numFaces: 1,
        outputFacialTransformationMatrixes: true, outputFaceBlendshapes: true,
      }),
      // Pose and hands are extras: if one won't load, eye contact still works.
      PoseLandmarker.createFromOptions(fileset, { baseOptions: base(MODELS.pose), runningMode: 'VIDEO', numPoses: 1 }).catch(() => null),
      HandLandmarker.createFromOptions(fileset, { baseOptions: base(MODELS.hand), runningMode: 'VIDEO', numHands: 2 }).catch(() => null),
    ])
    return { face, pose, hand }
  })
  return landmarkersPromise
}

// Head direction from the face's 4x4 transform (column-major, like the server's numpy matrix):
// the third column is where the face points. Pitch > 0 = looking up.
function headAngles(matrix) {
  const m = matrix.data
  const [x, y, z] = [m[8], m[9], m[10]]
  const yaw = (Math.atan2(x, z) * 180) / Math.PI
  const pitch = (Math.asin(Math.max(-1, Math.min(1, y))) * 180) / Math.PI
  return { yaw, pitch }
}

// startTracking(video, { clock, onEye }) -> { stop(), samples() }
//   clock(): seconds into the take, so samples line up with the transcript.
//   onEye(pct of the last ~10 s looking at the camera, or null before a face shows up).
// Each sample: { t, f face found, l looking at camera, d looking down, s smiling,
//                a face moving, m hands moving, x body midpoint 0..1 or null }.
export function startTracking(video, { clock, onEye }) {
  let stopped = false
  let timer
  const samples = []
  const meter = []
  let prevShapes = null
  const prevWrists = new Map()

  preloadTracking().then(({ face, pose, hand }) => {
    let last = 0
    const tick = () => {
      if (stopped) return
      if (video.readyState >= 2) {
        // detectForVideo needs strictly increasing timestamps
        const now = Math.max(performance.now(), last + 1)
        last = now
        samples.push(measure(face.detectForVideo(video, now), pose?.detectForVideo(video, now), hand?.detectForVideo(video, now)))
        meter.push(samples.at(-1).l)
        if (meter.length > METER_SAMPLES) meter.shift()
        onEye?.(Math.round((100 * meter.filter(Boolean).length) / meter.length))
      }
      timer = setTimeout(tick, TICK_MS)
    }
    tick()
  }).catch(() => onEye?.(null))

  const measure = (faceRes, poseRes, handRes) => {
    const s = { t: Math.round(clock() * 100) / 100, f: 0, l: 0, d: 0, s: 0, a: 0, m: 0, x: null }
    const matrix = faceRes.facialTransformationMatrixes?.[0]
    if (faceRes.faceLandmarks?.length && matrix) {
      const { yaw, pitch } = headAngles(matrix)
      s.f = 1
      s.l = Math.abs(yaw) <= YAW_OK && Math.abs(pitch) <= PITCH_OK ? 1 : 0
      s.d = pitch < -PITCH_OK ? 1 : 0
      const cats = faceRes.faceBlendshapes?.[0]?.categories ?? []
      const score = (name) => cats.find((c) => c.categoryName === name)?.score ?? 0
      s.s = (score('mouthSmileLeft') + score('mouthSmileRight')) / 2 > SMILE ? 1 : 0
      const shapes = [...cats].sort((a, b) => (a.categoryName < b.categoryName ? -1 : 1)).map((c) => c.score)
      if (prevShapes && prevShapes.length === shapes.length) {
        const delta = shapes.reduce((sum, v, i) => sum + Math.abs(v - prevShapes[i]), 0) / shapes.length
        s.a = delta > ANIMATED_DELTA ? 1 : 0
      }
      if (shapes.length) prevShapes = shapes
    }

    const hands = handRes?.landmarks ?? []
    hands.forEach((lm, i) => {
      const side = handRes.handedness?.[i]?.[0]?.categoryName ?? String(i)
      const prev = prevWrists.get(side)
      if (prev && Math.hypot(lm[0].x - prev.x, lm[0].y - prev.y) > WRIST_MOVE) s.m = 1
      prevWrists.set(side, { x: lm[0].x, y: lm[0].y })
    })
    if (!hands.length) prevWrists.clear()

    const body = poseRes?.landmarks?.[0]
    if (body) {
      const vis = (i) => body[i].visibility ?? 0
      const [a, b] = Math.min(vis(23), vis(24)) > 0.5 ? [body[23], body[24]] : [body[11], body[12]]
      s.x = Math.round(((a.x + b.x) / 2) * 10000) / 10000
    }
    return s
  }

  return {
    stop() { stopped = true; clearTimeout(timer) },
    samples: () => samples.slice(),
  }
}
