import React, { useMemo, useState } from "react";
import { Alert, Modal, Switch } from "antd";
import { CheckCircleOutlined } from "@ant-design/icons";
import { Link } from "react-router-dom";
import { api, store, uiText } from "../../lib";
import { useNotification } from "../../util/hooks";
import SettingRow from "./SettingRow";

/** The workspace switch between simple approval and batches. */
const SimpleApprovalSetting = () => {
  const simpleApproval = store.useState((s) =>
    Boolean(s.user?.simple_approval)
  );
  const activeLang = store.useState((s) => s.language.active);
  const text = useMemo(() => uiText[activeLang], [activeLang]);
  const [saving, setSaving] = useState(false);
  // Rejected submissions that keep the switch on
  const [rejected, setRejected] = useState(0);
  const { notify } = useNotification();

  const save = (turnOn) => {
    setSaving(true);
    setRejected(0);
    api
      .put("tenant/simple-approval", { simple_approval: turnOn })
      .then(({ data }) => {
        store.update((s) => {
          s.user = { ...s.user, simple_approval: data.simple_approval };
        });
        notify({
          type: "success",
          message: turnOn ? text.simpleApprovalIsOn : text.simpleApprovalIsOff,
        });
      })
      .catch((e) => {
        console.error(e);
        const data = e?.response?.data;
        if (data?.rejected) {
          setRejected(data.rejected);
          return;
        }
        notify({
          type: "error",
          message: data?.message || text.errorSomething,
        });
      })
      .finally(() => {
        setSaving(false);
      });
  };

  const confirmChange = (turnOn) => {
    const effects = turnOn
      ? text.simpleApprovalOnEffects
      : text.simpleApprovalOffEffects;
    Modal.confirm({
      title: turnOn ? text.simpleApprovalOnTitle : text.simpleApprovalOffTitle,
      width: 520,
      content: (
        <ul style={{ paddingLeft: 16, marginBottom: 0 }}>
          {effects.map((effect) => (
            <li key={effect}>{effect}</li>
          ))}
        </ul>
      ),
      okText: turnOn ? text.simpleApprovalTurnOn : text.simpleApprovalTurnOff,
      cancelText: text.cancelButton,
      onOk: () => {
        save(turnOn);
      },
    });
  };

  return (
    <SettingRow
      icon={<CheckCircleOutlined />}
      title={text.simpleApprovalTitle}
      description={text.simpleApprovalDesc}
      action={
        <Switch
          aria-label={text.simpleApprovalTitle}
          checked={simpleApproval}
          loading={saving}
          onChange={confirmChange}
        />
      }
    >
      {rejected > 0 && (
        <Alert
          type="warning"
          showIcon
          message={text.simpleApprovalBlocked.replace("{count}", rejected)}
          description={
            <Link to="/control-center/approvals?status=rejected">
              {text.simpleApprovalShowRejected}
            </Link>
          }
        />
      )}
    </SettingRow>
  );
};

export default SimpleApprovalSetting;
