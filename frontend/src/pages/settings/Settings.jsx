import React, { useMemo, useState } from "react";
import "./style.scss";
import { Layout, Row, Button } from "antd";
import { TeamOutlined } from "@ant-design/icons";
import { config, store, uiText } from "../../lib";
import { Link } from "react-router-dom";
import { Breadcrumbs, DescriptionPanel } from "../../components";
import Sidebar from "../../components/sidebar";
import { Can } from "../../components/can";
import BrandingModal from "./BrandingModal";
import SettingRow from "./SettingRow";
import SimpleApprovalSetting from "./SimpleApprovalSetting";

const SHOW_ORGANISATIONS_PANEL = false;

const Settings = () => {
  const { language, tenant } = store.useState((s) => s);
  const { active: activeLang } = language;
  const text = useMemo(() => {
    return uiText[activeLang];
  }, [activeLang]);
  const [brandingOpen, setBrandingOpen] = useState(false);

  return (
    <div id="settings">
      <Layout>
        <Sidebar />
        <Layout className="site-layout">
          <div className="description-container">
            <Row justify="space-between">
              <Breadcrumbs
                pagePath={[
                  {
                    title: text.settings,
                    link: "/settings",
                  },
                ]}
              />
            </Row>
            <DescriptionPanel
              description={text.settingsDescriptionPanel}
              title={text.settings}
            />
          </div>
          <div style={{ padding: 24 }}>
            <div className="setting-list">
              {SHOW_ORGANISATIONS_PANEL && (
                <Can I="manage" a="master-data">
                  <SettingRow
                    icon={<TeamOutlined />}
                    title={text.orgPanelTitle}
                    description={text.orgPanelDescription}
                    action={
                      <Link to="/control-center/master-data/organisations">
                        <Button type="primary" shape="round">
                          {text.orgPanelButton}
                        </Button>
                      </Link>
                    }
                  />
                </Can>
              )}
              <Can I="manage" a="all">
                <SettingRow
                  icon={
                    <img
                      src={tenant?.logo || config.siteLogo}
                      alt="Workspace Logo"
                      onError={(e) => {
                        e.target.onerror = null;
                        e.target.src = config.siteLogo;
                      }}
                    />
                  }
                  title={text.brandingPanelTitle}
                  description={text.brandingPanelDescription}
                  action={
                    <Button
                      type="primary"
                      shape="round"
                      onClick={() => {
                        setBrandingOpen(true);
                      }}
                    >
                      {text.brandingPanelButton}
                    </Button>
                  }
                />
                <SimpleApprovalSetting />
              </Can>
            </div>
          </div>
        </Layout>
      </Layout>
      <BrandingModal
        open={brandingOpen}
        onClose={() => {
          setBrandingOpen(false);
        }}
      />
    </div>
  );
};

export default React.memo(Settings);
