// Which Netlify deploy is building this copy of the site.
// "production" is the live site (main branch). The staging branch builds as
// "branch-deploy", pull requests as "deploy-preview", and a local `npm start`
// has no CONTEXT at all, so everything except production counts as not live.
const context = process.env.CONTEXT || "local";

module.exports = {
  context,
  isLive: context === "production"
};
