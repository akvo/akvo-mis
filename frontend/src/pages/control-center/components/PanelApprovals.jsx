import React, { useState, useEffect, useMemo } from "react";
import { Table, Tabs, Row, Button } from "antd";
import { api, store, config, uiText } from "../../../lib";
import { Link } from "react-router-dom";
import { columnsApproval } from "../../approvals";
import { reviewColumns } from "../../approvals/reviewColumns";
import "./style.scss";
import { DescriptionPanel } from "../../../components";

const PanelApprovals = () => {
  const [approvalsPending, setApprovalsPending] = useState([]);
  const [approvalTab, setApprovalTab] = useState("my-pending");
  const [total, setTotal] = useState(0);
  const [loading, setLoading] = useState(true);
  const { user: authUser, levels } = store.useState((s) => s);

  const simpleApproval = Boolean(authUser?.simple_approval);

  const { approvalsLiteral } = config;

  const { language } = store.useState((s) => s);
  const { active: activeLang } = language;

  const text = useMemo(() => {
    return uiText[activeLang];
  }, [activeLang]);

  const approvalsText = approvalsLiteral();

  const panelItems = useMemo(() => {
    const items = [
      {
        key: "my-pending",
        label: `${text.approvalsTab1} ${approvalsText}`,
      },
      {
        key: "subordinate",
        label: text.approvalsTab2,
      },
    ];
    if (authUser.is_superuser) {
      return items.filter((item) => item.key !== "subordinate");
    }
    return items;
  }, [authUser, text, approvalsText]);

  useEffect(() => {
    if (!simpleApproval) {
      return;
    }
    setLoading(true);
    api
      .get("pending-review?status=pending&page=1")
      .then((res) => {
        setApprovalsPending(
          res.data.data.slice(0, 5).map((d) => ({ ...d, key: d.id }))
        );
        setTotal(res.data.total);
      })
      .catch((e) => {
        console.error(e);
      })
      .finally(() => {
        setLoading(false);
      });
  }, [simpleApproval]);

  useEffect(() => {
    if (simpleApproval) {
      return;
    }
    setLoading(true);
    let url = "/form-pending-batch/?page=1";
    if (approvalTab === "subordinate") {
      url = "/form-pending-batch/?page=1&subordinate=true";
    }
    api
      .get(url)
      .then((res) => {
        const newData = res.data.batch.map((item, index) => ({
          ...item,
          key: index.toString(),
        }));
        setApprovalsPending(newData);
        setLoading(false);
      })
      .catch((e) => {
        console.error(e);
        setLoading(false);
      });
  }, [approvalTab, simpleApproval]);

  return (
    <div id="panel-approvals">
      <div className="row">
        <div className="flex-1">
          <h2>{approvalsText}</h2>
        </div>
        <div>
          <img src="/assets/approval.png" width={100} height={100} />
        </div>
      </div>
      <DescriptionPanel
        description={
          <div>
            {simpleApproval
              ? text.panelApprovalsDescSimple
              : text.panelApprovalsDesc}
          </div>
        }
      />
      {simpleApproval ? (
        <p>{text.reviewWaitingCount.replace("{count}", total)}</p>
      ) : (
        <Tabs
          defaultActiveKey={approvalTab}
          items={panelItems}
          onChange={setApprovalTab}
        />
      )}
      <Table
        dataSource={approvalsPending}
        loading={loading}
        columns={simpleApproval ? reviewColumns(text) : columnsApproval(levels)}
        pagination={{ position: ["none", "none"] }}
        scroll={{ y: 270 }}
      />
      <Row justify="space-between" className="approval-links">
        <Link to="/control-center/approvals">
          <Button type="primary" shape="round">
            View All
          </Button>
        </Link>
      </Row>
    </div>
  );
};

export default PanelApprovals;
