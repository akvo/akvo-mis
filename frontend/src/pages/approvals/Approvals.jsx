import React, { useEffect, useMemo, useState } from "react";
import "./style.scss";
import { Row, Col, Tabs } from "antd";
import { Breadcrumbs } from "../../components";
import { api, store, uiText, config } from "../../lib";
import BatchApprovals from "./BatchApprovals";
import ReviewQueue from "./ReviewQueue";

const Approvals = () => {
  const user = store.useState((s) => s.user);
  const activeLang = store.useState((s) => s.language.active);
  const text = useMemo(() => uiText[activeLang], [activeLang]);
  const [hasBatches, setHasBatches] = useState(false);
  const [tab, setTab] = useState("submissions");
  const [batchesDecided, setBatchesDecided] = useState(0);

  const simpleApproval = Boolean(user?.simple_approval);

  // Batches made before simple approval was turned on are finished the old way
  useEffect(() => {
    if (!simpleApproval) {
      return () => {};
    }
    let active = true;
    const urls = ["", "&subordinate=true"].map(
      (filter) => `/form-pending-batch/?page=1${filter}`
    );
    Promise.all(urls.map((url) => api.get(url)))
      .then((responses) => {
        if (active) {
          setHasBatches(responses.some((res) => res.data.total > 0));
        }
      })
      .catch((e) => {
        console.error(e);
      });
    return () => {
      active = false;
    };
  }, [simpleApproval, batchesDecided]);

  const pagePath = [
    {
      title: "Control Center",
      link: "/control-center",
    },
    {
      title: config.approvalsLiteral(),
    },
  ];

  const renderContent = () => {
    if (!simpleApproval) {
      return <BatchApprovals />;
    }
    return (
      <Tabs
        type="card"
        activeKey={hasBatches ? tab : "submissions"}
        onChange={setTab}
        renderTabBar={(props, TabBar) =>
          hasBatches ? <TabBar {...props} /> : <></>
        }
        items={[
          {
            key: "submissions",
            label: text.reviewSubmissionsTab,
            children: <ReviewQueue />,
          },
          ...(hasBatches
            ? [
                {
                  key: "batches",
                  label: text.reviewBatchesTab,
                  children: (
                    <BatchApprovals
                      onDecided={() => setBatchesDecided((prev) => prev + 1)}
                    />
                  ),
                },
              ]
            : []),
        ]}
      />
    );
  };

  return (
    <div id="approvals">
      <div className="description-container">
        <Row justify="space-between">
          <Col>
            <Breadcrumbs pagePath={pagePath} />
          </Col>
        </Row>
      </div>
      <div className="table-section">
        <div className="table-wrapper">
          <div style={{ padding: 0, minHeight: "40vh" }}>{renderContent()}</div>
        </div>
      </div>
    </div>
  );
};

export default React.memo(Approvals);
