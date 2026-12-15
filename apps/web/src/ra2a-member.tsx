import type { Participant } from "@superhive/protocol";
import { t } from "./i18n";
import { MemberBadge } from "./member-badge";

/**
 * RA2A peer 成员的徽标：名称后「RA2A」胶囊（灰色描边），悬停看说明。
 * 只在 provider === "ra2a" 时显示；普通本地成员照常不挂任何东西。
 */
export function Ra2aMemberBadge({ participant }: { participant: Participant }) {
  if (participant.provider !== "ra2a") return null;
  return (
    <MemberBadge level="info" hint={t("跨域 RA2A 对端，房间里的消息可转交给它处理")}>
      {t("RA2A")}
    </MemberBadge>
  );
}
