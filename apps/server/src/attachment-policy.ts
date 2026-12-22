// Each feature can be enabled for an independent pilot group. The read and
// withdrawal paths remain available even when all new work is paused.
function enabled(value: string | undefined, project: string) {
  return value === undefined || value === '*' || value.split(',').some((id) => id.trim() === project)
}
export function attachmentPolicy(project: string) {
  return {
    uploads: enabled(process.env.LINKER_ATTACHMENT_UPLOADS, project),
    inputs: enabled(process.env.LINKER_ATTACHMENT_INPUTS, project),
    outputs: enabled(process.env.LINKER_ATTACHMENT_OUTPUTS, project),
  }
}
