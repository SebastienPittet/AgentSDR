import { CampaignMap } from "@/components/campaigns/CampaignMap";
import { requirePageOrgContext } from "@/lib/auth/context";
import { getCampaignMap } from "@/lib/campaigns/journey.server";
import { runInOrganization } from "@/lib/tenancy/scope";

export const dynamic = "force-dynamic";

export default async function CampaignMapPage() {
  const ctx = await requirePageOrgContext();
  const map = await runInOrganization(ctx.organizationId, () => getCampaignMap());
  return (
    <div className="flex h-full overflow-hidden bg-bg-white-0">
      <div className="min-w-0 flex-1 overflow-y-auto">
        <CampaignMap rules={map.rules} />
      </div>
    </div>
  );
}
