import os

from oci_docker.compose import ByHand, Project, Version, fill, plan_edits, plan_variable, version_of

from .fake_docker import Scene


class Edits(Scene):
    def plan(self, *texts, old="a/web:1.2.3", new="a/web:1.2.4"):
        paths = []
        for n, text in enumerate(texts):
            paths.append(self.root / f"{n}.yaml")
            paths[-1].write_text(text)
        return plan_edits(Project("p", str(self.root), tuple(map(str, paths))), {"web": (old, new)})

    def test_only_the_version_changes(self):
        for quote in ("", "'", '"'):
            text = f"# á\nservices:\n  db: {{image: x}}\n  web:\n    environment: [A=1]\n    image:   {quote}a/web:1.2.3{quote}  # note\n\n"
            (path, before, after), = self.plan(text)
            self.assertEqual((before, after), (text, text.replace("1.2.3", "1.2.4")))

    def test_what_a_person_must_edit(self):
        service = "services:\n  web:\n    "
        for text in (service + "image: &i a/web:1.2.3\n", service + "image: a/web:${V}\n", service + "image: ${I}\n", service + "image: >\n      a/web:1.2.3\n",
                     service + "image: a/web:1.2.3\n    image: a/web:1.2.3\n", "x: &i a/web:1.2.3\n" + service + "image: *i\n",
                     "x: &x\n  image: a/web:1.2.3\n" + service + "<<: *x\n", "x: &x\n  image: a/web:1.2.3\nservices:\n  web: *x\n",
                     service + "build: .\n", service + "image: a/web:1.2\n", "services: [", "services:\n"):
            with self.subTest(text), self.assertRaises(ByHand):
                self.plan(text)

    def test_the_last_file_that_names_it_wins(self):
        one, two = "services: {web: {image: 'a/web:1.2.2'}}\n", "services: {web: {image: 'a/web:1.2.3'}}\n"
        (path, _, after), = self.plan(one, two, "services: {web: {restart: always}}\n")
        self.assertTrue(path.endswith("1.yaml"))
        self.assertIn("1.2.4", after)

    def test_a_link_is_not_followed(self):
        path = self.root / "real.yaml"
        path.write_text("services: {web: {image: a/web:1.2.3}}\n")
        (self.root / "link.yaml").symlink_to(path)
        with self.assertRaises(ByHand):
            plan_edits(Project("p", "/", (str(self.root / "link.yaml"),)), {"web": ("a/web:1.2.3", "a/web:1.2.4")})

    def test_saving_keeps_mode_and_refuses_a_file_that_moved(self):
        path = self.root / "f.yaml"
        path.write_text("a")
        os.chmod(path, 0o640)
        spare = self.root / ".f.new"
        spare.touch(0o600)
        fill(path, b"a", b"b", spare)
        self.assertEqual((path.read_text(), spare.read_text(), spare.stat().st_mode & 0o777), ("a", "b", 0o640))
        with self.assertRaises(ByHand):
            fill(path, b"z", b"c", spare)
        self.assertEqual((path.read_text(), spare.read_text()), ("a", "b"))


class Variables(Scene):
    TWO = "services:\n  web:\n    image: a/web:${V:-release}\n  brain:\n    image: 'b/brain:${V}'\n  db:\n    image: mariadb:12\n"

    def find(self, text=TWO, env="V=1.2.3\n", more="", service="web"):
        (self.root / "c.yaml").write_text(text + more)
        (self.root / ".env").write_text(env)
        return version_of(Project("p", str(self.root), (str(self.root / "c.yaml"),)), service)

    def test_who_follows_it(self):
        self.assertEqual(self.find(), Version("V", str(self.root / ".env"), ("brain", "web")))
        self.assertIsNone(self.find(service="db"))
        self.assertEqual(self.find(self.TWO.replace("${V}", "$V")).services, ("brain", "web"))

    def test_only_its_line_changes(self):
        for before in ("V=1.2.3\n", "V=1.2.3", "A=1\r\nV=1.2.3\r\nB=2\r\n", "V='1.2.3'  # mine\n", '# V=1.2.3\nV="1.2.3" \nVV=1.2.3\n'):
            version = self.find(env=before)
            (self.root / ".env").write_bytes(before.encode())
            path, now, after = plan_variable(version, "1.2.3", "1.2.4")
            self.assertEqual((now, after), (before, "1.2.4".join(before.rsplit("1.2.3", 1)) if "VV" not in before else before.replace('"1.2.3"', '"1.2.4"')))
        for text in ("V=1.2.30\n", "V=v1.2.3\n", "V='1.2.3\n", "V=1.2.3#x\n"):
            with self.subTest(text), self.assertRaises(ByHand):
                plan_variable(self.find(env=text), "1.2.3", "1.2.4")

    def test_what_a_person_must_edit(self):
        for more, env in (("    environment: {X: 'at ${V}'}\n", "V=1\n"), ("    labels: ['x=$V']\n", "V=1\n"), ("", "A=1\n"), ("", "V=1\nV=2\n"), ("", "V=1\nexport V=2\n"), ("", "V=1\nW=${V}x\n"),
                          ("    extends: {service: web}\n", "V=1\n"), ("include: [other.yaml]\n", "V=1\n"), ("x-more: ${V:-2}\n", "V=1\n")):
            with self.subTest(more or env), self.assertRaises(ByHand):
                self.find(more=more, env=env)
        self.find()
        (self.root / ".env").rename(self.root / "real")
        with self.assertRaises(ByHand):
            version_of(Project("p", str(self.root), (str(self.root / "c.yaml"),)), "web")
        (self.root / ".env").symlink_to(self.root / "real")
        with self.assertRaises(ByHand):
            version_of(Project("p", str(self.root), (str(self.root / "c.yaml"),)), "web")
