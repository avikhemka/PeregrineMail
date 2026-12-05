// Settings › AI groups, each in its own file, ordered by `order` (60 is Answer chips; 70–80 are
// free). A new group is one file calling registerSettingsGroup({ section: "ai", order: 70, … })
// and one import here.
import "./provider";
import "./model";
import "./accounts";
import "./language";
import "./auto";
import "./chips";
import "./usage";
import "../ai.css";
