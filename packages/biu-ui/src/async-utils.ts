export async function runWithFinally<T = void>(
  task: () => Promise<T>,
  onFinally: () => void,
): Promise<T> {
  try {
    return await task()
  } finally {
    onFinally()
  }
}
