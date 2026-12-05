import { revalidatePath } from "next/cache";
import { setReviewActionStatus } from "@/lib/store/weekly-reviews";

export function ReviewActionControls({ id }: { id: string }) {
  async function update(form: FormData) {
    "use server";
    const status = form.get("status");
    if (status !== "done" && status !== "dismissed") throw new Error("Invalid review action status.");
    setReviewActionStatus(id, status);
    revalidatePath("/");
    revalidatePath("/today");
    revalidatePath("/[group]/today", "page");
  }
  return (
    <form action={update} className="flex gap-3 text-sm">
      <button className="underline" name="status" value="done">Mark done</button>
      <button className="underline" name="status" value="dismissed">Dismiss</button>
    </form>
  );
}
