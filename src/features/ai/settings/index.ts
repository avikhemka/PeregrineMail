// Settings › AI groups, each in its own file, ordered by `order` (60–80 are free). A new group is
// one file calling registerSettingsGroup({ section: "ai", order: 60, … }) and one import here.
import "./provider";
import "./model";
import "./accounts";
import "./language";
import "./auto";
import "./usage";
import "../ai.css";
