import { requestConfirmDialog } from "~/confirmDialog";

import { cloudMachines } from "../../connection/cloudMachines";

/** Destroying deletes the sandbox and everything in it, so it is always asked first. */
export async function confirmDestroyCloudMachine(
  machine: { readonly id: string },
  message: string,
) {
  const confirmed = await requestConfirmDialog(message, {
    variant: "destructive",
    initialFocus: "cancel",
  });
  if (confirmed) void cloudMachines.destroy(machine.id);
  return confirmed === true;
}
